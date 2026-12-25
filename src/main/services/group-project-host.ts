/**
 * GroupProjectHost — the one authoritative writer for group projects (#3356).
 *
 * Every change to a group project's record, membership or board goes through
 * this service. Changes to one group project are serialized, each gets the next
 * sequence number for that group project, and the number is saved (in
 * `<id>/host.json`, before the change itself) so it keeps increasing across
 * restarts. Remote writes over Annex (#3363) arrive through the same methods.
 *
 * The registry, board and membership stores are private to this module: a
 * guard test fails any other module that writes them.
 */

import type {
  BulletinMessage,
  GroupProject,
  GroupProjectChange,
  GroupProjectChangePart,
  GroupProjectCreateOptions,
  GroupProjectDeliveryHold,
  GroupProjectDeliveryMembers,
  GroupProjectHost,
  DigestSince,
  GroupProjectMemberView,
  GroupProjectMembership,
  GroupProjectNetworkRefusal,
  GroupProjectNetworkState,
  GroupProjectOperations,
  GroupWriteOutcome,
  GroupProjectScope,
  GroupProjectScopeOptions,
  GroupProjectTombstone,
  TopicDigest,
} from '../../shared/group-project-types';
import { deliveryHold, isValidBoardIncarnation, isValidPostId } from '../../shared/group-project-identity';
import {
  GroupProjectScopeError, memberInScope, membersLeavingScope, resolveGroupProjectScope, sameGroupProjectScope,
} from '../../shared/group-project-scope';
import { canonicalMemberAddress, memberAddress } from '../../shared/group-project-members';
import { getDefaultGroupProjectDisabledToolsFromMetadata } from '../../shared/group-project-permissions';
import { noteLocalGroupPost } from './group-project-local-origin';
import { parseAgentAddress } from '../../shared/agent-address';
import { keyedSerialQueue } from '../util/serial-queue';
import { groupProjectRegistry } from './group-project-registry';
import {
  PROJECT_CHANNELS, destroyBulletinBoard, ensureInboxChannel, ensureProjectChannels, flushAllBulletinBoards,
  getBulletinBoard, normalizeChannelName, resolveInboxChannel, retireGroupCreationBoard,
} from './group-project-bulletin';
import { GroupProjectHostError } from './group-project-host-error';
import { type OutboxItem, underPairing, whileActive, writeActive } from './group-project-outbox';
import { RemoteGroupWrites, type RemoteWriteGate } from './group-project-remote-writes';
import { GroupWriteSender } from './group-project-sending';
import { emptyMembership, readMembershipFile, validateMembership, writeMembershipFile, membershipRevisionWitness } from './group-project-membership-file';
import * as fs from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import {
  assertGroupProjectId,
  groupProjectDir,
  hostStatePath,
  replicaStatePath,
  replicaTombstonesPath,
  tombstonesPath,
} from './group-project-paths';
import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  changesDefaultTools,
  isEmptyPatch,
  membershipPatch,
  perToolDefaults,
  removesDefaultTools,
  type GroupProjectUpdateFields,
  type QueuedWrite,
  type ReplicaSnapshot,
  type SyncRequest,
  type SyncResponse,
  type WriteAuthor,
  type WriteRequest,
  type WriteResponse,
} from '../../shared/group-project-network';
import {
  NETWORK_STATE,
  readJsonFile,
  StaleAnswerError,
  storedList,
  staleUnless,
  whileCurrent,
  writeJsonFile,
} from './group-project-json-file';
import * as annexIdentity from './annex-identity';
import { networkEnabled } from './annex-settings';
import type { SettingsCommitPrecondition } from './settings-store';
import * as annexPeers from './annex-peers';
import * as projectStore from './project-store';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { annexEphemeralSession } from './annex-network-profile';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { publishAppEvent } from './app-event-bus';
import { projectsExplicitlyLinked } from './group-project-linked-agents';
import { canonical } from '../../shared/canonical';
import { errorText } from '../../shared/error-text';
import {
  deferGroupCreationNotification,
  assertGroupWriteCurrent,
  beforeGroupWriteEffect,
  currentGroupWriteScope,
  groupWritePrecondition,
  withoutGroupWriteScope,
  type GroupWriteAuthority,
} from './group-project-write-authority';
import { projectLinksStore } from './project-links-store';
import { markBoardChanged } from './group-change-signal';
import type { GroupScopeMemberOutcome } from '../../shared/remote-group-scope-apply';
import type { ScopeRecordTransition } from './group-project-registry';
import type { McpBinding } from './clubhouse-mcp/types';
import {
  bindGroupCopy,
  bindMembershipChange,
  keepInactiveMembers,
  personInLocalWindow,
  switchOffMembersOf,
} from './group-project-bindings';
import { listenerSet } from '../util/listener-set';
import { DEFAULTS_BACK_ON, mergedDefaults, ownToolList, sameJson } from './group-project-write-rules';

export { GroupProjectHostError, type GroupProjectHostErrorCode } from './group-project-host-error';
export type { RemoteWriteCheck, RemoteWriteGate, RemoteWritePending } from './group-project-remote-writes';

let scopeProjectRevision = 0;
let watchingScopeProjects = false;
const scopeRecordIds = new WeakMap<GroupProject, string>();
/** Main-owned native witness; never serialized or accepted from a controller. */
export interface GroupScopeApplyWitness {
  key: string;
  transition: ScopeRecordTransition;
  membership: GroupProjectMembership;
  preview: { scope: GroupProjectScope; leaving: GroupProjectMemberView[]; returning: GroupProjectMemberView[] };
  saved: GroupProjectScope;
  projects: Array<{ id: string; name: string }>;
  options: GroupProjectScopeOptions;
  check(): void;
  membershipChanged(membership: GroupProjectMembership): void;
  bindingRemoved(binding: McpBinding): void;
}

/**
 * A listed peer not yet trusted for new shared state: a vouched desktop still
 * pending reciprocal confirmation, or one that must pair again. An unlisted
 * machine is judged by network membership alone.
 */
function peerUnconfirmed(machine: string): boolean {
  const fp = machine.toLowerCase();
  const peer = annexPeers.listPeers().find((p) => p.fingerprint.toLowerCase() === fp);
  return !!peer && (!!peer.networkPending || annexPeers.peerNeedsPairing(peer));
}

/** Transient result of this update, never inferred from other queued writes or persisted in the record. */
export type GroupProjectUpdateResult = GroupProject & { writeOutcome: GroupWriteOutcome };

/** #3431's review contract, shared by scope changes and linked-copy departures. */
export function requireExactLeavingReview(leaving: readonly string[], confirmed: readonly string[] | undefined, kind = 'change'): void {
  const addresses = new Set(confirmed ?? []);
  if (leaving.length !== addresses.size || leaving.some((address) => !addresses.has(address))) {
    throw new GroupProjectHostError('changed', `The members who would leave have changed. Review the ${kind} again.`);
  }
}

/** Who is a member now; #3357 registers its policy, otherwise wires decide. */
export type GroupProjectMemberResolver = (project: GroupProject, membership: GroupProjectMembership) => Promise<GroupProjectMemberView[]>;

/** Internal delivery-side member resolver exposing durable/helper/quick kind, runId, and unverified local ids. */
export type GroupProjectDeliveryMemberResolver = (project: GroupProject, membership: GroupProjectMembership) => Promise<GroupProjectDeliveryMembers>;

/** Verified board incarnation and any active identity hold for automatic group-project delivery. */
export interface GroupProjectDeliveryIdentity {
  boardIncarnation: string | null;
  hold: GroupProjectDeliveryHold | null;
}

type DeliveryHoldProvider = (groupProjectId: string) => GroupProjectDeliveryHold | null;

/** How the host service reaches other computers in the network (#3363); group-project-network.ts provides it. */
export interface GroupProjectNetworkLink {
  /** Connected to that computer now. */
  connected(machine: string): boolean;
  /** A computer in this machine's Annex Network. */
  isMember(machine: string): boolean;
  machineName(machine: string): string | undefined;
  sync(machine: string, request: SyncRequest): Promise<SyncResponse>;
  sendWrites(machine: string, writes: QueuedWrite[]): Promise<WriteResponse>;
  /** Whether that computer, as a host, applies per-member tool changes; null when it couldn't be asked. */
  memberToolsSupport(machine: string): Promise<boolean | null>;
  /** Whether it merges per-tool default changes; absent means it doesn't. */
  defaultToolsSupport?(machine: string): Promise<boolean | null>;
  /** Tell the author of a refused write (an agent here), if there is one to tell. */
  notifyRefusal?(refusal: GroupProjectNetworkRefusal): void;
}
export interface ReplicaState { version: 1; syncedAt?: string; hostRemoved?: boolean }
/** A copy this computer dropped: deleted on its host, or no longer shared as of `seq`. */
interface ReplicaTombstone { groupProjectId: string; host: string; seq: number; at: string; kind: 'deleted' | 'unshared'; viewsPurged?: boolean }

function validateReplicaState(value: unknown): ReplicaState {
  const v = value as Partial<ReplicaState> | null;
  if (!v || typeof v !== 'object' || v.version !== 1) throw new Error('Group project copy state is not a valid version 1 record.');
  return { version: 1, ...(typeof v.syncedAt === 'string' && { syncedAt: v.syncedAt }), ...(v.hostRemoved === true && { hostRemoved: true }) };
}

/** The group projects whose queue the current async context holds through exclusive(). */
const exclusiveScope = new AsyncLocalStorage<ReadonlySet<string>>();

interface HostIncarnationMismatch {
  expected: string;
  observed: string;
  at: string;
}

interface HostState {
  version: 1;
  seq: number;
  boardIncarnation?: string;
  incarnationMismatch?: HostIncarnationMismatch;
}

function mintBoardIncarnation(): string {
  return randomBytes(16).toString('hex');
}

/** Tombstones are kept this long, and at most this many. */
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const TOMBSTONE_MAX = 1000;

function validateHostState(value: unknown): HostState {
  const v = value as Partial<HostState> | null;
  if (!v || typeof v !== 'object' || v.version !== 1 || !Number.isSafeInteger(v.seq) || (v.seq as number) < 0) {
    throw new Error('Group project host state is not a valid version 1 record.');
  }
  if (v.boardIncarnation !== undefined && !isValidBoardIncarnation(v.boardIncarnation)) {
    throw new Error('Group project host state contains an invalid boardIncarnation.');
  }
  let incarnationMismatch: HostIncarnationMismatch | undefined;
  if (v.incarnationMismatch !== undefined) {
    const m = v.incarnationMismatch as Partial<HostIncarnationMismatch> | null;
    if (!m || typeof m !== 'object' || !isValidBoardIncarnation(m.expected) || typeof m.observed !== 'string' || typeof m.at !== 'string') {
      throw new Error('Group project host state contains an invalid incarnationMismatch.');
    }
    incarnationMismatch = { expected: m.expected, observed: m.observed, at: m.at };
  }
  return {
    version: 1,
    seq: v.seq as number,
    ...(v.boardIncarnation !== undefined && { boardIncarnation: v.boardIncarnation }),
    ...(incarnationMismatch && { incarnationMismatch }),
  };
}

function validateTombstones(value: unknown): GroupProjectTombstone[] {
  if (!Array.isArray(value)) throw new Error('Group project tombstones are not a list.');
  return value.map((t) => {
    if (!t || typeof t !== 'object' || typeof t.groupProjectId !== 'string' || !Number.isSafeInteger(t.seq)
      || typeof t.deletedAt !== 'string' || !t.host || typeof t.host !== 'object'
      || (t.host.machine !== null && typeof t.host.machine !== 'string')
      || (t.state !== undefined && t.state !== 'deleting' && t.state !== 'deleted')) {
      throw new Error('Group project tombstones contain an invalid entry.');
    }
    return {
      groupProjectId: t.groupProjectId, host: { machine: t.host.machine }, seq: t.seq, deletedAt: t.deletedAt,
      state: t.state === 'deleting' ? 'deleting' : 'deleted',
    };
  });
}

/** A scope/cache omission is not a departure. Explicit removals and exclusions are. */
function confirmedDepartures(before: GroupProjectMembership, after: GroupProjectMembership): string[] {
  const remaining = new Set(after.explicit.map((m) => m.address));
  const excluded = new Set(before.excluded.map((m) => m.address));
  const scopeOnly = new Set(after.excluded.filter((m) => m.reason === 'scope').map((m) => m.address));
  return [...new Set([
    ...before.explicit.filter((m) => !m.autoProject && !remaining.has(m.address) && !scopeOnly.has(m.address)).map((m) => m.address),
    ...after.excluded.filter((m) => !excluded.has(m.address) && m.reason !== 'scope').map((m) => m.address),
  ])];
}

interface CommitContext {
  project: GroupProject;
  /** Take the next sequence number, saved before the change is made. Call it only when something will change. */
  reserve: (options?: { rotateIncarnation?: boolean }) => Promise<number>;
}

class GroupProjectHostService {
  /** Changes to one group project, in order. */
  private groupQueue = keyedSerialQueue();
  private hostStates = new Map<string, HostState>();
  private rollbackHolds = new Map<string, GroupProjectDeliveryHold>();
  private replicaIntegrityHolds = new Map<string, GroupProjectDeliveryHold>();
  private hostNotices = new Map<string, string>();
  private admissionBatches = new Map<string, { accepting: boolean; pending: Map<string, { name: string; address: string }>; promise: Promise<void> }>();
  private tombstones: GroupProjectTombstone[] | null = null;
  private reconciled: Promise<void> | null = null;
  private listeners = listenerSet<[change: GroupProjectChange]>();
  private memberResolver: GroupProjectMemberResolver | null = null;
  private deliveryMemberResolver: GroupProjectDeliveryMemberResolver | null = null;
  private deliveryHoldProvider: DeliveryHoldProvider | null = null;
  private membershipInventoryListeners = listenerSet<[groupProjectId: string]>();
  private link: GroupProjectNetworkLink | null = null;
  private remoteWriteGate: RemoteWriteGate | null = null;
  /** Catch-up from one host, one at a time, whoever asks. */
  private syncQueue = keyedSerialQueue();
  /** Every read-modify-write of the copies' tombstones. */
  private fileQueue = keyedSerialQueue();
  private replicaTombstones = storedList<ReplicaTombstone>(replicaTombstonesPath, NETWORK_STATE);
  private remoteWrites = this.createRemoteWrites();
  private sender = this.createSender();
  private writeGeneration = 0;

  // ── Identity ─────────────────────────────────────────────────────────────

  writeAuthorityGeneration(): number { return this.writeGeneration; }

  /** This machine's Annex fingerprint, or null with no lasting identity. */
  selfMachine(): string | null {
    if (annexEphemeralSession()) return null;
    try {
      return annexIdentity.getIdentity()?.fingerprint.toLowerCase() ?? null;
    } catch {
      // telemetry-exempt: an unreadable identity means no lasting fingerprint; annex-identity logs it
      return null;
    }
  }

  /**
   * The machine addresses are relative to. A null host is this machine, so this
   * machine's own fingerprint canonicalizes to the bare id for every record.
   */
  private hostMachineOf(project: GroupProject): string | null {
    return project.host?.machine ?? this.selfMachine();
  }

  /** Whether a host is this machine. Null is the machine whose registry holds the record. */
  isThisMachine(host: GroupProjectHost | undefined): boolean {
    const machine = host?.machine ?? null;
    return machine === null || machine === this.selfMachine();
  }

  // ── Serialization and sequence numbers ──────────────────────────────────

  /** `inQueue`: the caller already holds this group project's queue. */
  private run<T>(id: string, fn: () => Promise<T>, inQueue?: boolean): Promise<T> {
    if (inQueue) return fn();
    if (exclusiveScope.getStore()?.has(id)) {
      // Queuing behind the exclusive() that is running this call would wait forever.
      const error = new GroupProjectHostError('invalid', `A host write to ${id} inside exclusive() must pass { withinExclusive: true }.`);
      appLog('core:group-project', 'warn', error.message, { meta: { id, stack: error.stack } });
      return Promise.reject(error);
    }
    return this.groupQueue(id, fn);
  }

  private async readHostState(id: string): Promise<HostState> {
    let state = this.hostStates.get(id);
    if (state === undefined) {
      state = await readJsonFile(hostStatePath(id), (): HostState => ({ version: 1, seq: 0 }), validateHostState);
      this.hostStates.set(id, state);
    }
    return state;
  }

  private async seqOf(id: string): Promise<number> {
    return (await this.readHostState(id)).seq;
  }

  private async reserveSeq(id: string, options?: { rotateIncarnation?: boolean }): Promise<number> {
    const current = await this.readHostState(id);
    const next = current.seq + 1;
    const boardIncarnation = options?.rotateIncarnation
      ? mintBoardIncarnation()
      : (current.boardIncarnation ?? mintBoardIncarnation());
    const nextState: HostState = { version: 1, seq: next, boardIncarnation };
    assertGroupWriteCurrent(id);
    await writeJsonFile(hostStatePath(id), nextState, { precondition: groupWritePrecondition(id, 'sequence') });
    this.hostStates.set(id, nextState);
    this.rollbackHolds.delete(id);
    return next;
  }

  /**
   * Host-only atomic migration for legacy boards hosted on this machine:
   * mints and persists a 128-bit boardIncarnation once in host.json.
   * Caller must hold the project queue (or be inside exclusiveScope).
   */
  private async ensureHostIncarnationLocked(id: string): Promise<HostState> {
    const current = await this.readHostState(id);
    if (current.boardIncarnation) return current;
    const nextState: HostState = { version: 1, seq: current.seq, boardIncarnation: mintBoardIncarnation() };
    await writeJsonFile(hostStatePath(id), nextState);
    this.hostStates.set(id, nextState);
    appLog('core:group-project', 'info', 'Persisted board incarnation for legacy hosted group project', { meta: { groupProjectId: id } });
    groupProjectRegistry.touch();
    return nextState;
  }

  /** Register a provider for runtime delivery holds surfaced in local group-project views. */
  setDeliveryHoldProvider(provider: DeliveryHoldProvider | null): void {
    this.deliveryHoldProvider = provider;
  }

  /** Notify renderer views that local delivery hold state changed. */
  notifyDeliveryHoldChanged(): void {
    groupProjectRegistry.touch();
  }

  /** Subscribe to membership inventory reconciliations (used by delivery to re-check recipient holds). */
  onMembershipInventoryChanged(listener: (groupProjectId: string) => void): () => void {
    return this.membershipInventoryListeners.on(listener);
  }

  /** Called by group-project-membership when local membership inventory changes. */
  notifyMembershipInventoryChanged(groupProjectId: string): void {
    this.membershipInventoryListeners.emitToCurrent(groupProjectId);
  }

  /**
   * Verified board incarnation and any identity hold for automatic delivery.
   * Legacy boards hosted on this machine are atomically migrated in host.json;
   * replicas never mint an incarnation and hold until their host sends one.
   */
  async deliveryIdentity(id: string): Promise<GroupProjectDeliveryIdentity> {
    assertGroupProjectId(id);
    await this.reconcile();
    const project = await groupProjectRegistry.get(id);
    if (!project) return { boardIncarnation: null, hold: null };
    const replica = this.isReplica(project);
    try {
      const inQueue = !!exclusiveScope.getStore()?.has(id) || !!currentGroupWriteScope(id);
      const state = replica ? await this.readHostState(id) : await this.run(id, () => this.ensureHostIncarnationLocked(id), inQueue);
      const hold = replica ? this.replicaStateHold(id, state) : null;
      return hold ? { boardIncarnation: null, hold } : { boardIncarnation: state.boardIncarnation!, hold: null };
    } catch (err) {
      // telemetry-exempt: fail closed for automatic delivery; logged for diagnosis
      logFailure('core:group-project', replica ? 'Could not read replica host state; holding automatic delivery'
        : 'Could not read or migrate group project host state; holding automatic delivery', err, { groupProjectId: id }, 'error');
      return { boardIncarnation: null, hold: deliveryHold('unreadable_host_state', replica
        ? 'Automatic delivery is held because this copy’s host state could not be read.'
        : 'Automatic delivery is held because this group project’s host state could not be read or saved.') };
    }
  }

  private replicaStateHold(id: string, state: HostState): GroupProjectDeliveryHold | null {
    const integrity = this.replicaIntegrityHolds.get(id);
    if (integrity) return integrity;
    if (state.incarnationMismatch) {
      return { code: 'incarnation_mismatch', reason: 'Automatic delivery is held because the host’s board identity no longer matches this copy.', since: state.incarnationMismatch.at };
    }
    const rollback = this.rollbackHolds.get(id);
    if (rollback) return rollback;
    if (!state.boardIncarnation) {
      return deliveryHold('missing_incarnation', 'Automatic delivery is held until the host sends a verified board identity. Delivery will resume automatically once synced.');
    }
    return null;
  }

  private async deliveryHoldForView(project: GroupProject): Promise<GroupProjectDeliveryHold | null> {
    const held = this.deliveryHoldProvider?.(project.id) ?? this.replicaIntegrityHolds.get(project.id) ?? this.rollbackHolds.get(project.id);
    if (held) return held;
    try {
      const state = await this.readHostState(project.id);
      return state.incarnationMismatch || this.isReplica(project) ? this.replicaStateHold(project.id, state) : null;
    } catch {
      // telemetry-exempt: corrupt host.json surfaces a visible hold on the view
      return deliveryHold('unreadable_host_state', 'Automatic delivery is held because this group project’s host state could not be read.');
    }
  }

  /** Registry-load migrations run before records are exposed. Reserve first, as
   * ordinary commits do, so copies catch up even when no board posts changed.
   * Do not enter run(): the first reader may already hold that project's queue.
   */
  async reserveRegistryMigration(id: string): Promise<void> {
    await this.reserveSeq(id);
  }

  private emit(change: GroupProjectChange): void {
    if (deferGroupCreationNotification(change.groupProjectId, () => this.emit(change))) return;
    // Every board write, a trim and a copy catching up included, is told here once saved (#5470).
    if (change.part !== 'membership') markBoardChanged([change.groupProjectId]);
    withoutGroupWriteScope(() => this.listeners.emit(change));
  }

  private async requireProject(id: string): Promise<GroupProject> {
    assertGroupProjectId(id);
    await this.reconcile();
    const project = await groupProjectRegistry.get(id);
    if (!project) throw new GroupProjectHostError('not_found', `Group project ${id} not found.`);
    return project;
  }

  /**
   * One sequenced change. `apply` calls `reserve()` before it writes; a change
   * that turns out to change nothing doesn't reserve, and nothing is announced.
   */
  private async commit<T>(id: string, part: GroupProjectChangePart, apply: (ctx: CommitContext) => Promise<T>, inQueue = false, departed: string[] = []): Promise<T> {
    return this.run(id, async () => {
      const project = await this.requireProject(id);
      let seq: number | undefined;
      const reserve = async (options?: { rotateIncarnation?: boolean }) => {
        if (seq === undefined) seq = await this.reserveSeq(id, options);
        return seq;
      };
      const result = await apply({ project, reserve });
      if (seq !== undefined) this.emit({ groupProjectId: id, seq, part, ...(departed.length && { departed }) });
      return result;
    }, inQueue || !!currentGroupWriteScope(id));
  }

  // ── Tombstones and crash recovery ────────────────────────────────────────

  private async loadTombstones(): Promise<GroupProjectTombstone[]> {
    if (!this.tombstones) this.tombstones = await readJsonFile(tombstonesPath(), (): GroupProjectTombstone[] => [], validateTombstones);
    return this.tombstones;
  }

  private async tombstoneOf(id: string): Promise<GroupProjectTombstone | undefined> {
    return (await this.loadTombstones()).find((t) => t.groupProjectId === id);
  }

  /** Save the tombstones with `next` replacing any for its id. A pending one, or one whose data remains, is never pruned. */
  private async saveTombstone(next: GroupProjectTombstone): Promise<void> {
    const now = Date.now();
    const kept = (await this.loadTombstones())
      .filter((t) => t.groupProjectId !== next.groupProjectId)
      .filter((t, i, all) => t.state === 'deleting' || fs.existsSync(groupProjectDir(t.groupProjectId))
        || (now - Date.parse(t.deletedAt) < TOMBSTONE_TTL_MS && i >= all.length - (TOMBSTONE_MAX - 1)));
    const tombstones = [...kept, next];
    await writeJsonFile(tombstonesPath(), tombstones, { precondition: groupWritePrecondition(next.groupProjectId, 'delete-tombstone') });
    this.tombstones = tombstones;
  }

  /**
   * A delete that finished its tombstone but not its cleanup is completed on the
   * next start. A `deleting` one is left alone: its cascade (#3364) finishes it.
   */
  private reconcile(): Promise<void> {
    if (!this.reconciled) {
      this.reconciled = (async () => {
        for (const tombstone of await this.loadTombstones()) {
          if (tombstone.state === 'deleting') continue;
          if (await groupProjectRegistry.hasRecord(tombstone.groupProjectId)) {
            appLog('core:group-project', 'warn', 'Finishing an interrupted group project delete', { meta: { id: tombstone.groupProjectId } });
            await groupProjectRegistry.delete(tombstone.groupProjectId);
            await groupProjectRegistry.flush();
          }
          // Also when the record is gone: an earlier removal of its data may have failed.
          // A leftover directory is logged and retried next start, not a reason to refuse every group project.
          await destroyBulletinBoard(tombstone.groupProjectId);
        }
      })().catch((err) => {
        this.reconciled = null;
        throw err;
      });
    }
    return this.reconciled;
  }

  async listTombstones(): Promise<GroupProjectTombstone[]> {
    return (await this.loadTombstones()).map((t) => ({ ...t, host: { ...t.host } }));
  }

  /** Deletes begun but not finished, for the delete cascade's recovery (#3364). */
  async listPendingDeletes(): Promise<GroupProjectTombstone[]> {
    return (await this.listTombstones()).filter((t) => t.state === 'deleting');
  }

  // ── Records ──────────────────────────────────────────────────────────────

  private async view(project: GroupProject): Promise<GroupProject> {
    const network = await this.networkView(project).catch((): undefined => undefined);
    const deliveryHold = await this.deliveryHoldForView(project);
    const hostNotice = this.hostNotices.get(project.id);
    return {
      ...project, host: { machine: project.host?.machine ?? null }, seq: await this.seqOf(project.id).catch(() => 0),
      hostName: this.hostNameOf(project), ...(network && { network }), ...(deliveryHold && { deliveryHold }),
      ...(hostNotice && { hostNotice }),
    };
  }

  async list(): Promise<GroupProject[]> {
    await this.reconcile();
    return Promise.all((await groupProjectRegistry.list()).map((p) => this.view(p)));
  }

  async get(id: string): Promise<GroupProject | null> {
    assertGroupProjectId(id);
    await this.reconcile();
    const project = await groupProjectRegistry.get(id);
    return project ? this.view(project) : null;
  }

  /** `metadata` is main's own (#3547 marks a remote create with its request), never a caller's. */
  async create(name: string, options?: GroupProjectCreateOptions, internal: { metadata?: Record<string, unknown> } = {}): Promise<GroupProject> {
    await this.reconcile();
    const tombstoned = new Set((await this.loadTombstones()).map((t) => t.groupProjectId));
    const network = this.scopeOptions().network;
    const membershipOptions = options?.membership;
    if (membershipOptions !== undefined && (!membershipOptions || typeof membershipOptions !== 'object'
      || typeof membershipOptions.autoJoin !== 'boolean' || typeof membershipOptions.includeLinkedComputers !== 'boolean'
      || membershipOptions.excluded !== undefined && (!Array.isArray(membershipOptions.excluded) || membershipOptions.excluded.some((address) => typeof address !== 'string' || !address.trim())))) {
      throw new GroupProjectHostError('invalid', 'Invalid automatic membership options.');
    }
    // Validate addresses before creating anything. Membership and exclusions are written together below.
    const excluded = [...new Set((membershipOptions?.excluded ?? []).map((address) => canonicalMemberAddress(address, this.selfMachine())))];
    const created = await groupProjectRegistry.create(
      name, options, { machine: this.selfMachine() },
      (input, registered) => resolveGroupProjectScope(input, registered, network), (id) => !tombstoned.has(id), internal.metadata,
    );
    await this.commit(created.id, 'record', async ({ reserve }) => {
      const seq = await reserve();
      // A new group project has no wire members to carry over: its scope decides from the start (#3355).
      await writeMembershipFile(created.id, {
        ...emptyMembership(), scopeMembersRecorded: 'wire-3355', membershipPolicy: 'project-3546',
        autoJoin: created.scope?.level === 'project' && (membershipOptions?.autoJoin ?? true),
        includeLinkedComputers: created.scope?.level === 'project' && created.scope.reach === 'network' && (membershipOptions?.includeLinkedComputers ?? true),
        excluded: excluded.map((address) => ({ address, excludedAt: new Date().toISOString() })),
      });
      try {
        await ensureProjectChannels(created.id, seq);
      } catch (err) {
        // telemetry-exempt: logged; the group project exists and channels are seeded again on first join
        logFailure('core:group-project', 'Failed to seed project channels', err, { projectId: created.id });
      }
    });
    return this.view(created);
  }

  /** Finish one main-owned private creation after managed membership initialization. */
  async publishCreation(id: string): Promise<void> {
    const scope = currentGroupWriteScope(id);
    if (!scope?.creation) throw new Error('The original group creation is unavailable.');
    assertGroupWriteCurrent(id);
    await getBulletinBoard(id).flush();
    assertGroupWriteCurrent(id);
    await groupProjectRegistry.publishCreation(id);
    assertGroupWriteCurrent(id);
    for (const notify of scope.creation.notifications.splice(0)) withoutGroupWriteScope(notify);
  }

  /** Retire only this unpublished creation's private caches, including after authority loss. */
  discardCreation(id: string): void {
    const scope = currentGroupWriteScope(id);
    if (!scope?.creation || scope.creation.published) throw new Error('The private group creation is unavailable.');
    groupProjectRegistry.discardCreation(id);
    retireGroupCreationBoard(id);
  }

  /**
   * `defaultToolsOn`: the default tools the caller turned on; with it, its default
   * list only adds turn-offs besides those. Without it, a default list is taken
   * only if it turns nothing back on. A route that passes only the record's own
   * fields carries it as `metadata.defaultToolsOn`, which is never saved.
   */
  async update(
    id: string, update: GroupProjectUpdateFields & { defaultToolsOn?: string[] }, options: { withinExclusive?: boolean; author?: WriteAuthor } = {},
  ): Promise<GroupProjectUpdateResult | null> {
    const { defaultToolsOn: named, ...given } = update;
    let defaultToolsOn = named;
    let fields: GroupProjectUpdateFields = given;
    if (fields.metadata && 'defaultToolsOn' in fields.metadata) {
      const { defaultToolsOn: carried, ...metadata } = fields.metadata;
      fields = { ...fields, metadata };
      if (Array.isArray(carried) && carried.every((tool) => typeof tool === 'string')) defaultToolsOn ??= carried;
    }
    // The remote create mark (#3547) is main's own, set only at creation: no update writes or replaces it.
    if (fields.metadata && 'remoteCreate' in fields.metadata) {
      const { remoteCreate: _mark, ...metadata } = fields.metadata;
      fields = { ...fields, metadata };
    }
    const replica = await this.replicaFor(id).catch((): null => null);
    if (replica) {
      fields = this.defaultsForHost(replica, fields, defaultToolsOn);
      if (Object.keys(fields).length === 0) return { ...await this.view(replica), writeOutcome: { status: 'applied' } };
      const writeOutcome = await this.sender.forward<GroupWriteOutcome>(replica, { op: 'update', fields }, this.sender.replicaAuthor(options.author),
        () => ({ status: 'applied' }),
        item => ({ status: 'queued', waitingFor: this.hostNameOf(replica), since: item.queuedAt }));
      // Reconnect may settle this write during readback; preserve the outcome returned by its own forward.
      const current = await this.get(id);
      return current && { ...current, writeOutcome };
    }
    // An absent group project answers null.
    return this.unlessMissing<GroupProjectUpdateResult | null>(null, () => this.commit(id, 'record', async ({ project, reserve }) => {
      // Worked out here, against the defaults as they are now.
      const saving = mergedDefaults(project.metadata, defaultToolsOn ? perToolDefaults(project.metadata, fields, defaultToolsOn) : fields);
      const unchanged = (['name', 'description', 'instructions'] as const).every((key) => saving[key] === undefined || saving[key] === project[key])
        && (saving.metadata === undefined || sameJson({ ...project.metadata, ...saving.metadata }, project.metadata));
      if (unchanged) return { ...await this.view(project), writeOutcome: { status: 'applied' as const } };
      await reserve();
      const updated = await groupProjectRegistry.update(id, saving);
      return updated && { ...await this.view(updated), writeOutcome: { status: 'applied' as const } };
    }, options.withinExclusive));
  }

  /**
   * Run `fn` with this group project's writes held, so nothing changes it
   * meanwhile. Host writes inside `fn` pass `withinExclusive`.
   */
  exclusive<T>(id: string, fn: (current: { project: GroupProject; seq: number }) => Promise<T>): Promise<T> {
    return this.run(id, async () => {
      const project = await this.view(await this.requireProject(id));
      return this.holding(id, () => fn({ project, seq: project.seq ?? 0 }));
    });
  }

  /**
   * Begin deleting: save a `deleting` tombstone, hide the group project from
   * every reader and refuse further writes, then announce `deleted`. The record
   * and data stay until `finishDelete`, so a cascade can clean up around them and
   * recover after a crash. With `expectedSeq`, refuses (`changed`) if anything
   * changed since.
   */
  beginDelete(id: string, options: { expectedSeq?: number; withinExclusive?: boolean } = {}): Promise<GroupProjectTombstone> {
    assertGroupProjectId(id);
    return this.run(id, async () => {
      const project = await this.requireProject(id);
      if (this.isReplica(project)) throw this.notHost(project, 'delete');
      const current = await this.seqOf(id);
      if (options.expectedSeq !== undefined && options.expectedSeq !== current) {
        throw new GroupProjectHostError('changed', 'The group project changed after its impact was shown. Review it again before deleting.');
      }
      const tombstone: GroupProjectTombstone = {
        groupProjectId: id, host: { machine: project.host?.machine ?? null }, seq: current + 1,
        deletedAt: new Date().toISOString(), state: 'deleting',
      };
      const last = await this.view(project);
      await this.saveTombstone(tombstone);
      assertGroupWriteCurrent(id);
      await groupProjectRegistry.hide(id);
      this.emit({ groupProjectId: id, seq: tombstone.seq, part: 'deleted', project: last });
      return { ...tombstone, host: { ...tombstone.host } };
    }, options.withinExclusive);
  }

  /**
   * Finish a begun delete, once its cascade is done: mark the tombstone
   * `deleted`, then remove the record and the board, membership and sequence
   * state. Safe to repeat. A failed removal rejects, and the next start retries
   * it from the `deleted` tombstone.
   */
  finishDelete(id: string, options: { withinExclusive?: boolean } = {}): Promise<GroupProjectTombstone> {
    assertGroupProjectId(id);
    return this.run(id, async () => {
      const tombstone = await this.tombstoneOf(id);
      if (!tombstone) throw new GroupProjectHostError('not_found', `Group project ${id} has no delete in progress.`);
      const done: GroupProjectTombstone = { ...tombstone, state: 'deleted' };
      if (tombstone.state !== 'deleted') await this.saveTombstone(done);
      if (await groupProjectRegistry.hasRecord(id)) {
        await groupProjectRegistry.delete(id);
        await groupProjectRegistry.flush();
      }
      this.forgetHeldState(id);
      await destroyBulletinBoard(id, { strict: true });
      return { ...done, host: { ...done.host } };
    }, options.withinExclusive);
  }

  /** What is only in memory for a group project that is going away. */
  private forgetHeldState(id: string): void {
    this.hostStates.delete(id);
    this.rollbackHolds.delete(id);
    this.replicaIntegrityHolds.delete(id);
    this.hostNotices.delete(id);
  }

  /** Run `fn` with `id` marked as held by this async context, so a queued write from inside it fails fast. */
  private holding<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const held = new Set(exclusiveScope.getStore() ?? []);
    held.add(id);
    return exclusiveScope.run(held, fn);
  }

  /** Run `fn` in a tombstoned group project's queue, after its record is hidden or gone (#3364 recovery). */
  exclusivePending<T>(id: string, fn: (tombstone: GroupProjectTombstone) => Promise<T>): Promise<T> {
    assertGroupProjectId(id);
    return this.run(id, async () => {
      const tombstone = await this.tombstoneOf(id);
      if (!tombstone) throw new GroupProjectHostError('not_found', `Group project ${id} has no delete in progress.`);
      return this.holding(id, () => fn({ ...tombstone, host: { ...tombstone.host } }));
    });
  }

  /**
   * Delete a group project in one step: `beginDelete` then `finishDelete`. A
   * failed cleanup rejects after `deleted` was announced, and the next start
   * finishes it. Returns `{ deleted: false }` for an unknown or already deleted id.
   */
  async delete(id: string, options: { expectedSeq?: number; withinExclusive?: boolean } = {}): Promise<{ deleted: boolean; tombstone?: GroupProjectTombstone }> {
    assertGroupProjectId(id);
    return this.run(id, async () => {
      await this.reconcile();
      const existing = await groupProjectRegistry.get(id);
      if (!existing) return { deleted: false };
      if (this.isReplica(existing)) throw this.notHost(existing, 'delete');
      await this.beginDelete(id, { expectedSeq: options.expectedSeq, withinExclusive: true });
      return { deleted: true, tombstone: await this.finishDelete(id, { withinExclusive: true }) };
    }, options.withinExclusive);
  }

  // ── Membership ───────────────────────────────────────────────────────────

  async getMembership(id: string): Promise<GroupProjectMembership> {
    const project = await this.requireProject(id);
    return readMembershipFile(id, this.hostMachineOf(project));
  }

  /** The saved record for an inspection: finishes no interrupted delete and loads no registry. */
  peekMembership(id: string): Promise<GroupProjectMembership> {
    return readMembershipFile(id, null);
  }

  /** Change the membership record. `fn` edits a copy; a throw changes nothing. */
  async updateMembership(
    id: string,
    fn: (draft: GroupProjectMembership) => GroupProjectMembership | void | Promise<GroupProjectMembership | void>,
    // `switchesFor`: on a copy, the member whose tool switches a person or agent is setting.
    // `turnOn`: the tools they asked to turn on for that member; nothing else is sent as turned on.
    // `connectionOff`: on a copy, what a local member's connection has off now.
    options: { withinExclusive?: boolean; author?: WriteAuthor; precondition?: SettingsCommitPrecondition; switchesFor?: string; turnOn?: readonly string[]; connectionOff?: { address: string; tools: readonly string[] } } = {},
    // On a copy: `queued` names the write waiting for the host; `unchanged` says nothing was sent.
  ): Promise<{ membership: GroupProjectMembership; seq: number; queued?: boolean; operationId?: string; unchanged?: true }> {
    const replica = await this.replicaFor(id).catch((): null => null);
    if (replica) {
      // A copy sends the change as a patch, applied by the host to its own current record.
      const hostMachine = this.hostMachineOf(replica);
      const current = await readMembershipFile(id, hostMachine);
      const draft = structuredClone(current);
      const next = validateMembership((await fn(draft)) ?? draft, hostMachine);
      const patch = membershipPatch(current, next);
      // Switches go per member, as changes, so the host keeps what it has that this copy hasn't seen.
      delete patch.set.disabledTools;
      const memberTools = this.sender.memberToolChanges(replica, current, next, options.switchesFor, options.turnOn);
      if (memberTools) patch.memberTools = memberTools;
      const connection = options.connectionOff;
      const change = connection && memberTools?.[connection.address];
      // With a list of its own, a binding made again takes that list, so there is nothing to add to it.
      if (connection && change && !ownToolList(current, connection.address, hostMachine)) {
        const held = await this.sender.heldTools(id, connection.address, connection.tools, change.on);
        if (held.length > 0) change.held = held;
      }
      if (['autoJoin', 'includeLinkedComputers', 'membershipPolicy'].some((key) => key in patch.set)) {
        throw new GroupProjectHostError('not_host', 'Only the computer that holds this group project can change automatic membership.');
      }
      const seq = await this.seqOf(id);
      if (isEmptyPatch(patch)) return { membership: current, seq, unchanged: true };
      if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
      beforeGroupWriteEffect(id, 'replica-forward');
      const result = await this.sender.forward(replica, { op: 'membership', patch }, options.author ?? { label: 'membership' },
        () => ({ membership: next, seq }), item => ({ membership: next, seq, queued: true, operationId: item.id }));
      options.precondition?.atomicCommitted?.('');
      return result;
    }
    const departed: string[] = [];
    return this.commit(id, 'membership', async ({ project, reserve }) => {
      const hostMachine = this.hostMachineOf(project);
      const current = await readMembershipFile(id, hostMachine);
      const draft = structuredClone(current);
      const changed = validateMembership((await fn(draft)) ?? draft, hostMachine);
      // Only a person in a window on this computer may remove or change a switched-off member's row.
      const next = personInLocalWindow() ? changed : validateMembership(keepInactiveMembers(id, current, changed), hostMachine);
      if (sameJson(current, next)) return { membership: current, seq: await this.seqOf(id) };
      const currentCheck = options.precondition
        ? () => { options.precondition!.check(); return true; }
        : undefined;
      if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
      const seq = await reserve();
      if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
      // Fails closed: a member on another computer that can't be bound to the pairing with it now is not added.
      bindMembershipChange(id, current, next);
      if (currentCheck) await writeMembershipFile(id, next, currentCheck);
      else await writeMembershipFile(id, next);
      options.precondition?.atomicCommitted?.('');
      const candidates = confirmedDepartures(current, next);
      departed.push(...candidates);
      const scope = currentGroupWriteScope(id);
      if (scope?.confirmDepartures && candidates.length) {
        // Verify the saved departure against the native resolver, not the patch's assertion.
        const remaining = await this.resolveMembers(id);
        scope.confirmDepartures(candidates.filter(address => !remaining.some(member => member.address === address)), next);
      }
      const removed = current.explicit.filter((entry) => parseAgentAddress(entry.address).machine
        && !current.excluded.some((e) => e.address === entry.address)
        && (!next.explicit.some((e) => e.address === entry.address) || next.excluded.some((e) => e.address === entry.address)));
      await this.revokeRemoteRoles(id, removed.map((entry) => entry.address));
      return { membership: next, seq };
    }, options.withinExclusive, departed);
  }

  /** Remote members have no binding on the host; mirror the local leave lifecycle for their role grants. */
  private async revokeRemoteRoles(id: string, addresses: string[]): Promise<void> {
    if (!addresses.length) return;
    await import('./group-project-roles').then(async ({ revokeGroupProjectRoles }) => {
      for (const address of addresses) await revokeGroupProjectRoles(id, address);
    }).catch((error) => {
      if (currentGroupWriteScope(id)) throw error;
      // telemetry-exempt: as with local lifecycle cleanup, lack of membership already refuses role tools
      appLog('core:group-project', 'warn', 'Could not take roles from remote members that left', { meta: { groupProjectId: id, error: String(error) } });
    });
  }

  /** Membership may inspect only currently admitted network computers. */
  isNetworkMember(machine: string): boolean { return this.link?.isMember(machine) ?? false; }

  /** #3357 registers who is a member; until then, wires decide. */
  setMemberResolver(resolver: GroupProjectMemberResolver | null): void {
    this.writeGeneration++;
    this.memberResolver = resolver;
  }

  /** Internal delivery-side member resolver carrying durable/helper/quick kind, projectId, runId, and unverified ids. */
  setDeliveryMemberResolver(resolver: GroupProjectDeliveryMemberResolver | null): void {
    this.deliveryMemberResolver = resolver;
  }

  async resolveDeliveryMembers(id: string): Promise<GroupProjectDeliveryMembers> {
    const project = await this.requireProject(id);
    if (this.deliveryMemberResolver) {
      return this.deliveryMemberResolver(await this.view(project), await this.getMembership(id));
    }
    const members = await this.resolveMembers(id);
    return {
      members: members.map((m) => ({ ...m, kind: 'durable' as const })),
      unverified: [],
      verified: false,
    };
  }

  async resolveMembers(id: string): Promise<GroupProjectMemberView[]> {
    const project = await this.requireProject(id);
    if (this.memberResolver) return this.memberResolver(await this.view(project), await this.getMembership(id));
    const projects = await this.agentProjects();
    const seen = new Set<string>();
    const members: GroupProjectMemberView[] = [];
    for (const b of bindingManager.getAllBindings()) {
      if (b.targetKind !== 'group-project' || b.targetId !== id) continue;
      const address = this.addressOf(project, b.agentId);
      if (seen.has(address)) continue;
      seen.add(address);
      const projectId = projects.get(b.agentId);
      members.push({ address, name: b.agentName || b.agentId, ...(projectId && { projectId }) });
    }
    return members;
  }

  /** Each local agent's registered project: durable agents from their configs, others from their live registration. */
  private async agentProjects(): Promise<Map<string, string>> {
    return new Map([...(await this.agentFacts())].map(([id, fact]) => [id, fact.projectId]));
  }

  private async agentFacts(): Promise<Map<string, { projectId: string; name?: string }>> {
    const projects = await projectStore.list();
    const byAgent = new Map<string, { projectId: string; name?: string }>();
    for (const project of projects) {
      // Unreadable is not empty: its agents stay unknown, so a new join from it is refused
      // and a current member of it is never counted as leaving.
      let agents: readonly { id: string }[] = [];
      try {
        const read = await agentConfig.peekDurableConfigsChecked(project.path);
        if (read.readable) agents = read.agents;
        else appLog('core:group-project', 'warn', 'Could not read agents for group project scope', { meta: { projectId: project.id } });
      } catch (err) {
        // telemetry-exempt: logged; the project's agents stay unknown
        logFailure('core:group-project', 'Could not read agents for group project scope', err, { projectId: project.id });
      }
      for (const agent of agents as ReadonlyArray<{ id: string; name?: string }>) byAgent.set(agent.id, { projectId: project.id, ...(agent.name && { name: agent.name }) });
    }
    for (const [agentId, registration] of agentRegistry.getAllRegistrations()) {
      if (byAgent.has(agentId)) continue;
      const project = projects.find((p) => p.path === registration.projectPath);
      if (project) byAgent.set(agentId, { projectId: project.id });
    }
    return byAgent;
  }

  // ── Scope (#3355) ────────────────────────────────────────────────────────

  /** Whether network reach can be chosen now, and why not. */
  scopeOptions(): GroupProjectScopeOptions {
    if (!networkEnabled()) {
      return { network: { available: false, reason: 'Network reach needs Annex Network. Turn it on in Settings > Annex Network.' } };
    }
    if (!this.selfMachine()) {
      return { network: { available: false, reason: 'Network reach needs this computer in an Annex Network. Add a device in Settings > Annex Network first.' } };
    }
    return { network: { available: true } };
  }

  private async resolveScope(scope: unknown): Promise<GroupProjectScope> {
    const registered = new Set((await projectStore.list()).map((project) => project.id));
    try {
      return resolveGroupProjectScope({ scope }, registered, this.scopeOptions().network);
    } catch (err) {
      if (err instanceof GroupProjectScopeError) {
        throw new GroupProjectHostError(err.code === 'network_unavailable' ? 'network_unavailable' : 'invalid', err.message);
      }
      throw err;
    }
  }

  /** Who would leave if the scope changed to `scope`; nothing changes. */
  async previewScope(id: string, scope: unknown): Promise<{ scope: GroupProjectScope; leaving: GroupProjectMemberView[]; returning: GroupProjectMemberView[] }> {
    const next = await this.resolveScope(scope);
    const project = await this.requireProject(id);
    return {
      scope: next,
      leaving: await this.membersLeaving(project, next),
      returning: await this.returningWith(project, next),
    };
  }

  /** The complete original input to a human's remote scope review. No admission or effect. */
  async scopeApplyState(id: string, scope: GroupProjectScope): Promise<GroupScopeApplyWitness> {
    if (!watchingScopeProjects) {
      projectStore.onProjectsChanged(() => { scopeProjectRevision++; });
      watchingScopeProjects = true;
    }
    const projectRevision = scopeProjectRevision;
    const projects = await projectStore.list();
    const next = await this.resolveScope(scope);
    const project = await this.requireProject(id);
    if (this.isReplica(project)) throw this.notHost(project, 'change the scope of');
    if (!project.scope) throw new GroupProjectHostError('changed', 'The original scope is unavailable.');
    let identity = scopeRecordIds.get(project);
    if (!identity) { identity = randomUUID(); scopeRecordIds.set(project, identity); }
    const link = this.link, generation = this.writeGeneration, self = this.selfMachine();
    const links = projectLinksStore(), linked = canonical([links.view(), links.records()]);
    let bindings = bindingManager.getAllBindings().filter(b => b.targetKind === 'group-project' && b.targetId === id);
    let bindingContent = canonical(bindings);
    let record = canonical(project), membershipRevision = membershipRevisionWitness(id);
    const membership = await readMembershipFile(id, this.hostMachineOf(project));
    const options = this.scopeOptions();
    const check = () => {
      const actualBindings = bindingManager.getAllBindings().filter(b => b.targetKind === 'group-project' && b.targetId === id);
      if (groupProjectRegistry.getSync(id) !== project || canonical(project) !== record || this.isReplica(project)
        || actualBindings.length !== bindings.length || actualBindings.some((b, i) => b !== bindings[i]) || canonical(actualBindings) !== bindingContent
        || membershipRevisionWitness(id) !== membershipRevision || scopeProjectRevision !== projectRevision
        || this.link !== link || this.writeGeneration !== generation || this.selfMachine() !== self
        || canonical(this.scopeOptions()) !== canonical(options) || projectLinksStore() !== links
        || canonical([links.view(), links.records()]) !== linked) {
        throw new GroupProjectHostError('changed', 'The original scope review changed.');
      }
    };
    check();
    const leaving = await this.membersLeaving(project, next), returning = await this.returningWith(project, next);
    check();
    const labels = new Map(projects.map(p => [p.id, p.displayName || p.name]));
    const named = (m: GroupProjectMemberView): GroupProjectMemberView => ({ ...m,
      name: `${m.name}${m.projectId && labels.has(m.projectId) ? ` (${labels.get(m.projectId)})` : ''}` });
    const preview = { scope: next, leaving: leaving.map(named), returning: returning.map(named) };
    return { key: canonical([identity, record, projectRevision, projects, linked, membershipRevision, membership, bindingContent, next, preview]),
      saved: structuredClone(project.scope), membership: structuredClone(membership), preview,
      projects: projects.map(p => ({ id: p.id, name: p.displayName || p.name })), options,
      transition: { record: project, check, changed: () => { record = canonical(project); } }, check,
      bindingRemoved: removed => { bindings = bindings.filter(b => b !== removed); bindingContent = canonical(bindings); },
      membershipChanged: saved => {
        const leavingAddresses = new Set(leaving.map(m => m.address)), returningAddresses = new Set(returning.map(m => m.address));
        const kept = membership.excluded.filter(e => !returningAddresses.has(e.address));
        const expected = { ...membership, explicit: membership.explicit.filter(e => !leavingAddresses.has(e.address)), excluded: [
          ...kept, ...[...leavingAddresses].filter(address => !kept.some(e => e.address === address)).map(address => ({ address, reason: 'scope' })),
        ] };
        const comparable = { ...saved, excluded: saved.excluded.map(e => kept.some(k => k.address === e.address) ? e : { address: e.address, reason: e.reason }) };
        if (canonical(comparable) !== canonical(expected)) throw new Error('An unrelated membership transition replaced the scope review.');
        membershipRevision = membershipRevisionWitness(id);
      } };
  }

  private async membersLeaving(project: GroupProject, next: GroupProjectScope): Promise<GroupProjectMemberView[]> {
    const members = await this.resolveMembers(project.id);
    if ((await this.getMembership(project.id)).membershipPolicy !== 'project-3546') return membersLeavingScope(next, members);
    return members.filter((member) => {
      const machine = parseAgentAddress(member.address).machine;
      if (machine && next.level === 'project') {
        const self = this.selfMachine();
        return next.reach !== 'network' || !member.projectId || !self || !projectsExplicitlyLinked(self, next.projectId, machine, member.projectId);
      }
      return memberInScope(next, member) === false;
    });
  }

  /** Agents a scope moved out (excluded for scope) that `next` covers again: widening lets them back. */
  private async returningWith(project: GroupProject, next: GroupProjectScope): Promise<GroupProjectMemberView[]> {
    const hostMachine = this.hostMachineOf(project);
    const membership = await readMembershipFile(project.id, hostMachine);
    const facts = await this.agentFacts();
    return membership.excluded.flatMap((entry): GroupProjectMemberView[] => {
      if (entry.reason !== 'scope') return [];
      const agentId = this.localAgentId(project, entry.address);
      const fact = agentId ? facts.get(agentId) : undefined;
      if (memberInScope(next, { address: entry.address, projectId: fact?.projectId }) !== true) return [];
      return [{ address: entry.address, name: fact?.name ?? agentId ?? entry.address, ...(fact && { projectId: fact.projectId }) }];
    });
  }

  /**
   * Change a group project's scope. When members would leave, `confirmLeaving`
   * must list exactly their addresses, as shown by `previewScope`; otherwise
   * it refuses (`changed`) so the person reviews again. Members that leave lose
   * their live bindings and explicit entries.
   */
  async setScope(
    id: string, scope: unknown, options: { confirmLeaving?: readonly string[]; withinExclusive?: boolean;
      reviewed?: { witness: GroupScopeApplyWitness; outcomes: GroupScopeMemberOutcome[] } } = {},
  ): Promise<{ project: GroupProject; left: GroupProjectMemberView[] }> {
    const next = await this.resolveScope(scope);
    const replica = await this.replicaFor(id).catch((): null => null);
    if (replica) throw this.notHost(replica, 'change the scope of');
    return this.commit(id, 'record', async ({ project, reserve }) => {
      if (project.scope && sameGroupProjectScope(project.scope, next)) return { project: await this.view(project), left: [] };
      const reviewed = options.reviewed;
      reviewed?.witness.check();
      const leaving = await this.membersLeaving(project, next);
      const returning = new Set((await this.returningWith(project, next)).map((member) => member.address));
      requireExactLeavingReview(leaving.map((member) => member.address), options.confirmLeaving, 'scope change');
      // The original input and BOTH reviewed sets must still hold, under the
      // exclusive queue, before even a host pin or sequence reservation.
      reviewed?.witness.check();
      if (reviewed) {
        if (project !== reviewed.witness.transition.record || !sameGroupProjectScope(next, reviewed.witness.preview.scope)) throw new GroupProjectHostError('changed', 'The reviewed target changed.');
        requireExactLeavingReview([...returning], reviewed.witness.preview.returning.map(m => m.address), 'scope change');
      }
      const bindings = bindingManager.getAllBindings().filter(b => b.targetKind === 'group-project' && b.targetId === id
        && leaving.some(m => m.address === this.addressOf(project, b.agentId)));
      const remainingBindings = new Map<string, number>();
      for (const b of bindings) { const address = this.addressOf(project, b.agentId); remainingBindings.set(address, (remainingBindings.get(address) ?? 0) + 1); }
      // Shared with the network, a group project names its host by fingerprint: this computer.
      const self = this.selfMachine();
      if (next.reach === 'network' && !project.host?.machine && self) await groupProjectRegistry.pinHost(id, self, reviewed?.witness.transition);
      const seq = await reserve();
      const updated = await groupProjectRegistry.setScope(id, next, reviewed?.witness.transition);
      const hostMachine = this.hostMachineOf(project);
      const leavingAddresses = new Set(leaving.map((member) => member.address));
      if (leaving.length > 0 || returning.size > 0) {
        // Leavers are excluded, so neither a restore nor auto-join brings them back.
        // Scope exclusions the new scope covers are lifted: those agents may join again.
        const membership = await readMembershipFile(id, hostMachine);
        reviewed?.witness.check();
        if (reviewed && canonical(membership) !== canonical(reviewed.witness.membership)) throw new GroupProjectHostError('changed', 'The reviewed membership changed.');
        const explicit = membership.explicit.filter((entry) => !leavingAddresses.has(entry.address));
        const kept = membership.excluded.filter((entry) => !returning.has(entry.address));
        const already = new Set(kept.map((entry) => entry.address));
        const excludedAt = new Date().toISOString();
        const excluded = [
          ...kept,
          ...[...leavingAddresses].filter((address) => !already.has(address)).map((address) => ({ address, excludedAt, reason: 'scope' })),
        ];
        await writeMembershipFile(id, validateMembership({ ...membership, explicit, excluded }, hostMachine));
        if (reviewed) {
          reviewed.witness.check();
          for (const outcome of reviewed.outcomes) outcome.membership = 'saved';
          for (const outcome of reviewed.outcomes) if (outcome.kind === 'leaving' && !bindings.some(b => this.addressOf(project, b.agentId) === outcome.address)) outcome.binding = 'no_applicable_binding';
        }
        await this.revokeRemoteRoles(id, [...leavingAddresses].filter((address) => !!parseAgentAddress(address).machine));
        for (const b of bindings) {
          reviewed?.witness.check();
          assertGroupWriteCurrent(id);
          if (!bindingManager.getBindingsForAgent(b.agentId).includes(b)) throw new GroupProjectHostError('changed', 'The original member binding changed.');
          const address = this.addressOf(project, b.agentId);
          beforeGroupWriteEffect(id, 'binding');
          // Observe the actual splice synchronously, before listener code can
          // replace a binding. Listeners never inherit the write authority.
          withoutGroupWriteScope(() => bindingManager.unbind(b.agentId, id, removed => {
            if (removed !== b) throw new Error('The original member binding was not removed.');
            reviewed?.witness.bindingRemoved(removed);
            remainingBindings.set(address, (remainingBindings.get(address) ?? 1) - 1);
            if (reviewed && remainingBindings.get(address) === 0) for (const outcome of reviewed.outcomes) if (outcome.address === address) outcome.binding = 'observed_unbound';
          }));
        }
      }
      reviewed?.witness.check();
      if (reviewed) await groupProjectRegistry.flush(groupWritePrecondition(id, 'record-persist'));
      reviewed?.witness.check();
      appLog('core:group-project', 'info', 'Group project scope changed', { meta: { id, seq, scope: next, left: leaving.length } });
      return { project: await this.view(updated ?? project), left: leaving };
    }, options.withinExclusive);
  }

  /**
   * Once per group project (#3355 upgrade): record every agent bound to a
   * project-scoped group project as an explicit member, so its scope only
   * decides new joins and no current member is dropped. Helpers are recorded as
   * helpers; quick agents and agents on other machines are left to their runs.
   * Returns how many members were recorded.
   */
  async recordScopedWireMembers(): Promise<number> {
    const durable = new Map<string, { parentAgentId?: string }>();
    for (const project of await projectStore.list()) {
      try {
        const read = await agentConfig.peekDurableConfigsChecked(project.path);
        // A partial inventory would record too few members and mark the group project done: try again next rebuild.
        if (!read.readable) return 0;
        for (const agent of read.agents) durable.set(agent.id, agent);
      } catch {
        // telemetry-exempt: an unreadable project means the inventory is partial; the next rebuild tries again
        return 0;
      }
    }
    let recorded = 0;
    for (const gp of await this.list()) {
      if (gp.scope?.level !== 'project' || !this.isThisMachine(gp.host)) continue;
      const current = await this.getMembership(gp.id);
      // A managed record (#3357) holds its own members; only wire-membership group projects need carrying over.
      if (current.scopeMembersRecorded || current.membershipPolicy === 'project-3546' || current.autoJoin || current.autoJoinOffer !== undefined) continue;
      const bound = bindingManager.getAllBindings().filter((b) => b.targetKind === 'group-project' && b.targetId === gp.id);
      await this.updateMembership(gp.id, (draft) => {
        if (draft.scopeMembersRecorded || draft.membershipPolicy === 'project-3546' || draft.autoJoin || draft.autoJoinOffer !== undefined) return;
        draft.scopeMembersRecorded = 'wire-3355';
        const addedAt = new Date().toISOString();
        for (const binding of bound) {
          const config = durable.get(binding.agentId);
          if (!config) continue;
          const address = this.addressOf(gp, binding.agentId);
          if (draft.explicit.some((e) => e.address === address) || draft.excluded.some((e) => e.address === address)) continue;
          draft.explicit.push({
            address, kind: config.parentAgentId ? 'helper' : 'durable', addedAt,
            ...(binding.agentName && { name: binding.agentName }), migratedFrom: 'wire-3355',
          });
          recorded++;
        }
      });
    }
    return recorded;
  }

  /**
   * Whether an agent here is within a group project's scope (#3355), for an
   * explicit add. Fails closed: an unknown group project or project refuses.
   * A legacy record with no scope has nothing to check against.
   */
  async inScope(id: string, agentId: string): Promise<boolean> {
    const project = await groupProjectRegistry.get(id);
    if (!project) return false;
    if (!project.scope) return true;
    return (await this.inScopeHere(project, agentId, this.addressOf(project, agentId))) === true;
  }

  /** Refused for its scope: exclude the agent, so a stored wire coming back is refused too. */
  async excludeOutOfScope(
    id: string,
    agentId: string,
    options?: { precondition?: SettingsCommitPrecondition },
  ): Promise<void> {
    const project = await this.requireProject(id);
    const address = this.addressOf(project, agentId);
    const apply = (draft: GroupProjectMembership) => {
      if (draft.excluded.some((e) => e.address === address) || draft.explicit.some((e) => e.address === address)) return;
      draft.excluded.push({ address, excludedAt: new Date().toISOString(), reason: 'scope' });
    };
    if (options?.precondition) await this.updateMembership(id, apply, { precondition: options.precondition });
    else await this.updateMembership(id, apply);
  }

  /**
   * Whether an agent here is in a group project's scope. On a copy of a
   * project-scoped network group project, this computer's project counts when
   * it has the host project's repository key (#3363). Undefined when unknown.
   */
  private async inScopeHere(project: GroupProject, agentId: string, address: string): Promise<boolean | undefined> {
    const scope = project.scope!;
    if (scope.level !== 'project' || !this.isReplica(project)) {
      const projectId = scope.level === 'project' ? (await this.agentProjects()).get(agentId) : undefined;
      return memberInScope(scope, { address, projectId });
    }
    const projectId = (await this.agentProjects()).get(agentId);
    const local = projectId ? (await projectStore.list()).find((p) => p.id === projectId) : undefined;
    if (!local) return undefined;
    const membership = await this.getMembership(project.id);
    if (membership.membershipPolicy === 'project-3546') {
      const host = this.hostMachineOf(project), self = this.selfMachine();
      return !!host && !!self && projectsExplicitlyLinked(host, scope.projectId, self, local.id);
    }
    if (!project.scopeProjectKey) return undefined;
    try {
      return (await agentConfig.projectKey(local.path)) === project.scopeProjectKey;
    } catch {
      // telemetry-exempt: an unknown repository is neither in nor out
      return undefined;
    }
  }

  /** The message for an agent outside a group project's scope. */
  outOfScopeMessage(project: GroupProject, agentName: string): string {
    return `${agentName} is outside the scope of "${project.name}", so it can't join. Widen the scope in Settings > Group Projects first.`;
  }

  /**
   * Whether an agent here may join (#3355). A restore of a stored wire: yes,
   * unless excluded. A drawn wire: an explicit member yes; otherwise only within
   * the scope (so a redraw lifts a person's exclusion but never a scope
   * refusal), failing closed when its project can't be known.
   */
  async admits(id: string, agentId: string, options: { restore?: boolean } = {}): Promise<boolean> {
    const project = await groupProjectRegistry.get(id);
    if (!project) return false;
    const hostMachine = this.hostMachineOf(project);
    const address = this.addressOf(project, agentId);
    const membership = await readMembershipFile(id, hostMachine);
    // A stored wire coming back: refused when excluded, otherwise a pair that was already
    // a member, which a check never evicts.
    if (options.restore) return !membership.excluded.some((entry) => entry.address === address);
    // A drawn wire is a person's choice: it may lift an exclusion (#3357), but only within scope.
    if (membership.explicit.some((entry) => entry.address === address)) return true;
    // No recorded scope (an unresolved legacy record) has nothing to check against.
    if (!project.scope) return true;
    // A new join fails closed: an agent whose project can't be known is not admitted.
    return (await this.inScopeHere(project, agentId, address)) === true;
  }

  /**
   * The id of the agent on this machine that a member address names, or null
   * when it names an agent on another machine (#3363). Addresses are relative
   * to the group project's host: a bare id is an agent on the host, so on a
   * cached copy of a group project hosted elsewhere it is not local.
   */
  localAgentId(project: GroupProject, address: string): string | null {
    const parsed = parseAgentAddress(address.trim());
    const machine = parsed.machine ?? this.hostMachineOf(project);
    const self = this.selfMachine();
    return machine === null || machine === self ? parsed.agentId : null;
  }

  /**
   * The host-relative address for a reference made on this computer: a bare id
   * is an agent here (qualified with this machine on a copy of a group project
   * hosted elsewhere), and a qualified one is normalized.
   */
  addressOf(project: GroupProject, reference: string): string {
    const parsed = parseAgentAddress(reference.trim());
    return parsed.machine
      ? canonicalMemberAddress(reference, this.hostMachineOf(project))
      : memberAddress(parsed.agentId, this.selfMachine(), this.hostMachineOf(project));
  }

  /** The host-relative address of an agent here or on another machine. */
  memberAddress(project: GroupProject, agentId: string, machine?: string | null): string {
    return memberAddress(agentId, machine ?? this.selfMachine(), this.hostMachineOf(project));
  }

  // ── Board ────────────────────────────────────────────────────────────────
  // Every write takes `withinExclusive` for use inside `exclusive()`.

  async post(
    id: string, sender: string, topic: string, body: string,
    options: { withinExclusive?: boolean; chain?: string[]; author?: WriteAuthor; messageId?: string; urgent?: boolean; remoteOrigin?: boolean } = {},
  ): Promise<BulletinMessage> {
    const replica = await this.replicaFor(id);
    if (replica) {
      // A copy forwards to its host, which publishes the post's event where it lands (#3363).
      return this.sender.forward<BulletinMessage>(replica, { op: 'post', sender, topic, body, ...(options.urgent && { urgent: true }) }, options.author ?? { label: sender }, (result) => result as BulletinMessage, (item) => ({
        id: `queued_${item.id}`, sender, topic: normalizeChannelName(topic), body, timestamp: item.queuedAt, pending: { waitingFor: this.hostNameOf(replica) },
      }));
    }
    if (options.messageId !== undefined && !isValidPostId(options.messageId)) {
      throw new GroupProjectHostError('invalid', 'Invalid bulletin message id.');
    }
    let replayed = false;
    const message = await this.commit(id, 'board', async ({ project, reserve }) => {
      const board = getBulletinBoard(id);
      const canonicalTopic = normalizeChannelName(topic);
      const address = options.author?.agentId ? this.addressOf(project, options.author.agentId) : undefined;
      // A replayed remote post (#3363) returns the earlier message only when topic, body, and author match.
      const earlier = options.messageId ? await board.getMessageById(options.messageId) : null;
      if (earlier) {
        const sameTopic = normalizeChannelName(earlier.topic) === canonicalTopic;
        const sameBody = earlier.body === body;
        const sameSender = earlier.sender === sender;
        const sameAddress = !earlier.senderAddress || earlier.senderAddress === (address || undefined);
        if (!sameTopic || !sameBody || !sameSender || !sameAddress) {
          throw new GroupProjectHostError('refused', 'Message id already exists with different topic, body, or author.');
        }
        replayed = true;
        return earlier;
      }
      const posted = await board.postMessage(sender, topic, body, await reserve(), options.messageId, address || undefined, options.urgent);
      if (!options.remoteOrigin) noteLocalGroupPost(id, posted.id);
      return posted;
    }, options.withinExclusive);
    if (!replayed) publishAppEvent({ type: 'group_project.message_posted', groupProjectId: id, topic: message.topic, ...(options.chain && { chain: options.chain }) });
    return message;
  }

  /** False when there's no such message, or no such group project, as before #3356. */
  async deleteMessage(id: string, topic: string, messageId: string, options: { withinExclusive?: boolean; author?: WriteAuthor } = {}): Promise<boolean> {
    const replica = await this.replicaFor(id).catch((): null => null);
    if (replica) return this.sender.forward(replica, { op: 'deleteMessage', topic, messageId }, this.sender.replicaAuthor(options.author), Boolean, () => true);
    return this.unlessMissing(false, () => this.commit(id, 'board', async ({ reserve }) => {
      const board = getBulletinBoard(id);
      const message = await board.getMessageById(messageId);
      if (!message || message.topic !== normalizeChannelName(topic)) return false;
      await reserve();
      return board.deleteMessage(topic, messageId);
    }, options.withinExclusive));
  }

  async deleteTopic(id: string, topic: string, options: { withinExclusive?: boolean; author?: WriteAuthor } = {}): Promise<boolean> {
    const replica = await this.replicaFor(id).catch((): null => null);
    if (replica) return this.sender.forward(replica, { op: 'deleteTopic', topic }, this.sender.replicaAuthor(options.author), Boolean, () => true);
    return this.unlessMissing(false, () => this.commit(id, 'board', async ({ reserve }) => {
      const board = getBulletinBoard(id);
      if (!(await board.hasTopic(topic))) return false;
      await reserve();
      return board.deleteTopic(topic);
    }, options.withinExclusive));
  }

  private async unlessMissing<T>(fallback: T, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      // telemetry-exempt: an absent group project is an answer, not a failure; anything else rethrows
      if (err instanceof GroupProjectHostError && err.code === 'not_found') return fallback;
      throw err;
    }
  }

  async setTopicProtected(id: string, topic: string, isProtected: boolean, options: { withinExclusive?: boolean; author?: WriteAuthor } = {}): Promise<void> {
    const replica = await this.replicaFor(id);
    if (replica) return this.sender.forward(replica, { op: 'setTopicProtected', topic, isProtected }, this.sender.replicaAuthor(options.author), (): undefined => undefined, (): undefined => undefined);
    return this.commit(id, 'board', async ({ reserve }) => {
      const board = getBulletinBoard(id);
      await board.hasTopic(topic);
      if (board.isTopicProtected(topic) === isProtected) return;
      await reserve();
      board.setTopicProtected(topic, isProtected);
    }, options.withinExclusive);
  }

  async clearAll(id: string, options: { withinExclusive?: boolean } = {}): Promise<number> {
    const replica = await this.replicaFor(id);
    if (replica) throw this.notHost(replica, 'clear');
    return this.commit(id, 'board', async ({ reserve }) => {
      const board = getBulletinBoard(id);
      await board.hasTopic('general');
      if (board.totalMessageCount() === 0) return 0;
      await reserve({ rotateIncarnation: true });
      return board.clearAll();
    }, options.withinExclusive);
  }

  /** Save retention limits and trim the board to them, as one change. Unchanged limits that trim nothing take no number. */
  async setRetention(id: string, maxPerTopic: number, maxTotal: number, options: { withinExclusive?: boolean } = {}): Promise<number> {
    const replica = await this.replicaFor(id);
    if (replica) throw this.notHost(replica, 'change the retention of');
    return this.commit(id, 'record', async ({ project, reserve }) => {
      const board = getBulletinBoard(id);
      await board.hasTopic('general');
      const saved = project.metadata.maxPerTopic === maxPerTopic && project.metadata.maxTotal === maxTotal;
      if (saved && board.estimateTrimCount(maxPerTopic, maxTotal) === 0) {
        // The limits are already the saved ones: applying them in memory changes nothing on disk.
        board.setLimits(maxPerTopic, maxTotal);
        return 0;
      }
      // Applied only once the change has its number and the limits are saved, so a failed or
      // refused write leaves no unsaved limits in effect.
      await reserve();
      if (!saved) await groupProjectRegistry.update(id, { metadata: { maxPerTopic, maxTotal } });
      board.setLimits(maxPerTopic, maxTotal);
      return board.trimToLimits();
    }, options.withinExclusive);
  }

  /** Seed `general` and `control` and keep them protected. Changes nothing when they are. */
  async ensureChannels(id: string, options: { withinExclusive?: boolean } = {}): Promise<void> {
    const replica = await this.replicaFor(id);
    if (replica) {
      // A copy has what the host seeded; only ask when something's missing.
      if (await this.channelsReady(id)) return;
      return this.sender.forward(replica, { op: 'ensureChannels' }, { label: 'system' }, (): undefined => undefined, (): undefined => undefined);
    }
    return this.commit(id, 'board', async ({ reserve }) => {
      if (await this.channelsReady(id)) return;
      await ensureProjectChannels(id, await reserve());
    }, options.withinExclusive);
  }

  private async channelsReady(id: string): Promise<boolean> {
    const board = getBulletinBoard(id);
    for (const name of PROJECT_CHANNELS) {
      if (!(await board.hasTopic(name)) || !board.isTopicProtected(name)) return false;
    }
    return true;
  }

  /** One sequenced board change per reconcile, with fresh membership checked under its lock. */
  ensureMemberAdmissions(id: string, candidates: ReadonlyArray<{ name: string; address: string }>): Promise<void> {
    const running = this.admissionBatches.get(id);
    if (running?.accepting) {
      for (const member of candidates) running.pending.set(member.address, member);
      return running.promise;
    }
    const batch = { accepting: true, pending: new Map(candidates.map(m => [m.address, m])), promise: Promise.resolve() };
    this.admissionBatches.set(id, batch);
    batch.promise = Promise.resolve().then(async () => {
      while (batch.pending.size) {
        const next = [...batch.pending.values()];
        batch.pending.clear();
        await this.admitMemberBatch(id, next);
      }
      batch.accepting = false;
    }).finally(() => { if (this.admissionBatches.get(id) === batch) this.admissionBatches.delete(id); });
    return batch.promise;
  }

  private async admitMemberBatch(id: string, candidates: ReadonlyArray<{ name: string; address: string }>): Promise<void> {
    const gp = await this.get(id);
    if (!gp || this.isReplica(gp)) return;
    const board = getBulletinBoard(id);
    const alreadyAdmitted = async (name: string, address: string): Promise<boolean> => (await this.inboxClaim(id, name, address)).claimed;
    const pending: Array<{ name: string; address: string }> = [];
    const seen = new Set<string>();
    // Already-admitted groups never enter the write queue.
    for (const candidate of candidates) {
      const address = this.addressOf(gp, candidate.address);
      if (seen.has(address)) continue;
      seen.add(address);
      if (!(await alreadyAdmitted(candidate.name, address))) pending.push({ ...candidate, address });
    }
    if (!pending.length) return;
    await this.commit(id, 'board', async ({ project, reserve }) => {
      if (this.isReplica(project)) return;
      const { currentAdmissionMembers } = await import('./group-project-membership');
      const current = await currentAdmissionMembers(project, await this.getMembership(id));
      let channelsEnsured = false;
      const admitted: Array<{ address: string; name: string; messageId: string }> = [];
      for (const candidate of pending) {
        const machine = parseAgentAddress(candidate.address).machine;
        // A confirmed paired network identity is required; known members may be offline.
        // A vouched desktop still pending reciprocal confirmation, or one that must pair
        // again, gets no new inbox or join until it is confirmed (#3666 QA).
        if (machine && (!this.isNetworkMember(machine) || peerUnconfirmed(machine))) continue;
        const name = current.get(candidate.address);
        if (name === undefined || await alreadyAdmitted(name, candidate.address)) continue;
        const messageId = `join_${createHash('sha256').update(candidate.address).digest('hex')}`;
        const channel = await resolveInboxChannel(id, name, candidate.address);
        const legacy = (await board.inboxOwner(channel)) === candidate.address && await board.hasTopic(channel);
        const joined = legacy || !!(await board.getMessageById(messageId));
        const seq = await reserve();
        if (!channelsEnsured) { await ensureProjectChannels(id, seq); channelsEnsured = true; }
        await ensureInboxChannel(id, name, candidate.address, seq);
        if (!joined) admitted.push({ address: candidate.address, name, messageId });
      }
      if (admitted.length > 3) {
        const messageId = `joins_${createHash('sha256').update(admitted.map(m => m.address).sort().join('\0')).digest('hex')}`;
        await board.postMessage('system', 'system', `${admitted.length} agents joined project "${project.name}"`, await reserve(), messageId);
      } else {
        for (const member of admitted) await board.postMessage('system', 'system', `${member.name} joined project "${project.name}"`, await reserve(), member.messageId);
      }
    });
  }

  /** A member's inbox channel, and whether it is already theirs. */
  private async inboxClaim(id: string, name: string, address: string): Promise<{ channel: string; claimed: boolean }> {
    const board = getBulletinBoard(id);
    const channel = await resolveInboxChannel(id, name, address);
    return { channel, claimed: (await board.inboxOwner(channel)) === address && await board.hasTopic(channel) && board.isTopicProtected(channel) };
  }

  /** Seed a member's inbox, kept apart from any other member with the same name (#1646). Returns its channel. */
  async ensureInbox(id: string, agentName: string, address: string, options: { withinExclusive?: boolean } = {}): Promise<string> {
    const replica = await this.replicaFor(id);
    if (replica) {
      const canonical = this.addressOf(replica, address);
      const { channel, claimed } = await this.inboxClaim(id, agentName, canonical);
      if (claimed) return channel;
      return this.sender.forward(replica, { op: 'ensureInbox', agentName, address: canonical }, { label: agentName }, (result) => (typeof result === 'string' ? result : channel), () => channel);
    }
    return this.commit(id, 'board', async ({ project, reserve }) => {
      const canonical = this.addressOf(project, address);
      const { channel, claimed } = await this.inboxClaim(id, agentName, canonical);
      if (claimed) return channel;
      return ensureInboxChannel(id, agentName, canonical, await reserve());
    }, options.withinExclusive);
  }

  // ── Board reads ──────────────────────────────────────────────────────────
  // Reads never queue, so they are safe inside `exclusive()`. A group project
  // that doesn't exist, or is hidden by a delete (even one that began during
  // the read), answers as empty, as an unknown id always has.

  private async read<T>(id: string, empty: T, fn: (board: ReturnType<typeof getBulletinBoard>) => Promise<T>): Promise<T> {
    assertGroupProjectId(id);
    await this.reconcile();
    if (!(await groupProjectRegistry.get(id))) return empty;
    const result = await fn(getBulletinBoard(id));
    return (await groupProjectRegistry.get(id)) ? result : empty;
  }

  readDigest(id: string, since?: DigestSince, channels?: string[]): Promise<TopicDigest[]> {
    return this.read(id, [], (board) => board.getDigest(since, channels));
  }

  /** The board's topics, counts and protection. */
  digest(id: string): Promise<TopicDigest[]> {
    return this.readDigest(id);
  }

  readTopic(id: string, topic: string, since?: string, limit?: number): Promise<BulletinMessage[]> {
    return this.read(id, [], (board) => board.getTopicMessages(topic, since, limit));
  }

  readRecentBySeq(id: string, limit = 50): Promise<BulletinMessage[]> {
    return this.read(id, [], (board) => board.getRecentMessagesBySeq(limit));
  }

  readAll(id: string, since?: string, limit?: number): Promise<BulletinMessage[]> {
    return this.read(id, [], (board) => board.getAllMessages(since, limit));
  }

  getMessage(id: string, messageId: string): Promise<BulletinMessage | null> {
    return this.read<BulletinMessage | null>(id, null, (board) => board.getMessageById(messageId));
  }

  estimateTrim(id: string, maxPerTopic: number, maxTotal: number): Promise<number> {
    return this.read(id, 0, async (board) => {
      await board.hasTopic('general');
      return board.estimateTrimCount(maxPerTopic, maxTotal);
    });
  }

  /**
   * For a reviewed trim (`limits`) or clear (null) from a paired person (#3999): exactly what it would
   * remove, the saved limits, and the witnesses it is bound to. Reads only. A copy refuses: only the
   * computer that holds the board can change it.
   */
  async boardRetentionState(id: string, limits: { maxPerTopic: number; maxTotal: number } | null): Promise<{
    record: string; membership: string; saved: { maxPerTopic: number; maxTotal: number };
    preview: Awaited<ReturnType<ReturnType<typeof getBulletinBoard>['retentionPreview']>>;
  }> {
    const project = await this.requireProject(id);
    if (this.isReplica(project)) throw this.notHost(project, 'change the board of');
    const membership = createHash('sha256').update(canonical(await readMembershipFile(id, this.hostMachineOf(project)))).digest('hex');
    const board = getBulletinBoard(id);
    await board.hasTopic('general');
    const preview = await board.retentionPreview(limits);
    const record = this.boardRecordWitness(id);
    if (!record) throw new GroupProjectHostError('not_found', `Group project ${id} not found.`);
    return { record, membership, preview,
      saved: { maxPerTopic: (project.metadata?.maxPerTopic as number) ?? 500, maxTotal: (project.metadata?.maxTotal as number) ?? 2500 } };
  }

  /** The board's in-memory revision, synchronously, for a check just before a reviewed effect. */
  boardRevisionWitness(id: string): string {
    return getBulletinBoard(id).revisionWitness();
  }

  /** One durable write of a reviewed board change: the record, then the board. */
  async persistBoard(id: string): Promise<void> {
    await groupProjectRegistry.flush();
    await getBulletinBoard(id).flush();
  }

  /** The held record a reviewed board change was bound to, synchronously; null when hidden, gone or a copy. */
  boardRecordWitness(id: string): string | null {
    const project = groupProjectRegistry.getSync(id);
    if (!project || this.isReplica(project)) return null;
    return createHash('sha256').update(canonical({ id: project.id, createdAt: project.createdAt, host: project.host ?? null,
      scope: project.scope ?? null, maxPerTopic: project.metadata?.maxPerTopic ?? null, maxTotal: project.metadata?.maxTotal ?? null })).digest('hex');
  }

  /** The inbox channel of a member, without changing anything. */
  async inboxFor(id: string, agentName: string, address?: string): Promise<string> {
    const project = await this.requireProject(id);
    return resolveInboxChannel(id, agentName, address && this.addressOf(project, address));
  }

  // ── Network group projects (#3363) ───────────────────────────────────────
  // A network group project is held by its host. Other computers in the Annex
  // Network keep a copy (a replica: a record here whose host is another
  // computer) that follows the host's sequence numbers, and send writes to the
  // host, queued while it is away. group-project-network.ts carries the
  // requests; everything that touches the stores is here.

  /** Set by the network service at startup; tests set a fake. */
  setNetworkLink(link: GroupProjectNetworkLink | null): void {
    this.writeGeneration++;
    this.link = link;
  }

  /** Who the host checks a remote write against (#3360 sets one); none allows every network computer. */
  setRemoteWriteGate(gate: RemoteWriteGate | null): void {
    this.writeGeneration++;
    this.remoteWriteGate = gate;
  }

  /** A cached copy of a group project hosted on another computer. */
  isReplica(project: GroupProject): boolean {
    return !this.isThisMachine(project.host);
  }

  private async replicaFor(id: string): Promise<GroupProject | null> {
    assertGroupProjectId(id);
    const project = await groupProjectRegistry.get(id);
    return project && this.isReplica(project) ? project : null;
  }

  /**
   * A copy's change to the defaults as what it sends: per tool, for the host to
   * merge into its own. A whole list that turns something back on is refused, and
   * one that changes nothing here is left out.
   */
  private defaultsForHost(replica: GroupProject, fields: GroupProjectUpdateFields, defaultToolsOn: string[] | undefined): GroupProjectUpdateFields {
    if (!defaultToolsOn && !fields.defaultTools) {
      if (!changesDefaultTools(fields)) return fields;
      if (removesDefaultTools(replica.metadata, fields)) throw new GroupProjectHostError('refused', DEFAULTS_BACK_ON);
    }
    const sending = fields.defaultTools ? fields : perToolDefaults(replica.metadata, fields, defaultToolsOn ?? []);
    const off = getDefaultGroupProjectDisabledToolsFromMetadata(replica.metadata);
    const { defaultTools, ...rest } = sending;
    return defaultTools && defaultTools.on.length === 0 && defaultTools.off.every((tool) => off.includes(tool)) ? rest : sending;
  }

  hostNameOf(project: GroupProject): string {
    if (!this.isReplica(project)) return 'This computer';
    return this.link?.machineName(project.host!.machine!) || 'another computer';
  }

  private notHost(project: GroupProject, what: string): GroupProjectHostError {
    return new GroupProjectHostError('not_host', `Only ${this.hostNameOf(project)} can ${what} this group project.`);
  }

  private async replicaState(id: string): Promise<ReplicaState> {
    return readJsonFile(replicaStatePath(id), (): ReplicaState => ({ version: 1 }), validateReplicaState);
  }

  private async networkView(project: GroupProject): Promise<GroupProjectNetworkState | undefined> {
    if (project.scope?.reach !== 'network') return undefined;
    const refusals = (await this.sender.outbox.refusals.load()).filter((r) => r.groupProjectId === project.id);
    const waitingWrites = (await this.sender.outbox.load()).filter((i) => i.groupProjectId === project.id && i.attempt === undefined).length;
    if (!this.isReplica(project)) return { role: 'host', state: 'online', waitingWrites, refusals };
    const replica = await this.replicaState(project.id).catch((): ReplicaState => ({ version: 1 }));
    const host = project.host!.machine!;
    const state = replica.hostRemoved || (this.link && !this.link.isMember(host)) ? 'host-removed'
      : this.link?.connected(host) ? 'online' : 'cached';
    return { role: 'replica', state, waitingWrites, ...(replica.syncedAt && { syncedAt: replica.syncedAt }), refusals };
  }

  // ── Changes made here to other computers' group projects ─────────────────

  private createSender(): GroupWriteSender {
    return new GroupWriteSender(this, {
      link: () => this.link,
      replicaFor: (id) => this.replicaFor(id),
      replicaState: (id) => this.replicaState(id),
      hostMachineOf: (project) => this.hostMachineOf(project),
      seqOf: (id) => this.seqOf(id),
      agentFacts: () => this.agentFacts(),
    });
  }

  /** A group project's changes made here: those waiting for its host, and those answered in the last hour. */
  operations(id: string): Promise<GroupProjectOperations> { return this.sender.operations(id); }

  onOperationsChanged(listener: (groupProjectId: string) => void): () => void { return this.sender.outbox.onOperationsChanged(listener); }

  /** The person has seen a group project's refusals. */
  dismissRefusals(id: string): Promise<void> { return this.sender.outbox.dismissRefusals(id); }

  /** Human main-window bookkeeping only. This never authorizes or dispatches a write. */
  dismissUnknown(id: string, operationId: string, current: () => void): Promise<boolean> { return this.sender.dismissUnknown(id, operationId, current); }

  /** A member's switch changes from this copy that its host hasn't confirmed. */
  unansweredSwitchChanges(id: string, address: string): Promise<{ waiting: string[]; unconfirmed: string[] }> { return this.sender.unansweredSwitchChanges(id, address); }

  /** What is off for a member on this copy beyond the host's record. */
  localDisabledTools(id: string, address: string): Promise<string[]> { return this.sender.localDisabledTools(id, address); }

  /** What default changes still waiting for the host turn off on this copy; undefined when none wait. */
  waitingDefaultToolsOff(id: string): Promise<string[] | undefined> { return this.sender.waitingDefaultToolsOff(id); }

  forgetHostSupport(machine: string): void { this.sender.forgetHostSupport(machine); }

  /** For a copy: whether its host applies per-member tool changes; null when this isn't a copy or it can't be asked now. */
  hostTakesMemberTools(id: string): Promise<boolean | null> { return this.sender.hostTakesMemberTools(id); }

  /** Send what waits for `host`, then catch up with it. */
  flushOutbox(host: string, options: { onlyIfChanged?: boolean } = {}): Promise<void> { return this.sender.flushOutbox(host, options); }

  /** Refuse what has waited more than a day for a host that is still away; a flush does this itself (#4435). */
  expireOutbox(host: string): Promise<void> { return this.sender.expireOutbox(host); }

  // ── Copies of other computers' group projects ────────────────────────────

  /** Recorded before a copy is dropped, so a late answer from its host can't bring it back. */
  /** False, writing nothing, when `current` says the answer it came from no longer holds. */
  private recordReplicaTombstone(tombstone: ReplicaTombstone, current: () => boolean = () => true): Promise<boolean> {
    return this.fileQueue('replica-tombstones', async () => {
      const now = Date.now();
      const items = [...(await this.replicaTombstones.load())
        .filter((t) => !(t.groupProjectId === tombstone.groupProjectId && t.host === tombstone.host))
        .filter((t) => now - Date.parse(t.at) < TOMBSTONE_TTL_MS), tombstone].slice(-TOMBSTONE_MAX);
      if (!current()) return false;
      try {
        await this.replicaTombstones.save(items, whileCurrent(current));
      } catch (err) {
        if (err instanceof StaleAnswerError) return false;
        throw err;
      }
      return true;
    });
  }

  private forgetReplicaTombstone(id: string, host: string, current?: () => boolean): Promise<void> {
    return this.fileQueue('replica-tombstones', async () => {
      const items = (await this.replicaTombstones.load()).filter((t) => !(t.groupProjectId === id && t.host === host));
      await this.replicaTombstones.save(items, whileCurrent(current));
    });
  }

  /**
   * Every group project removed here: deleted on this computer, or a copy
   * dropped (#3363). A Canvas save naming one of them has it taken out.
   */
  async removedGroupProjectIds(): Promise<string[]> {
    const ids = new Set((await this.loadTombstones()).map((t) => t.groupProjectId));
    for (const t of await this.replicaTombstones.load()) ids.add(t.groupProjectId);
    return [...ids];
  }

  /** Dropped copies whose Canvas cards and wires haven't been removed yet (a crash or failure since). */
  async pendingViewPurges(): Promise<string[]> {
    return (await this.replicaTombstones.load()).filter((t) => !t.viewsPurged).map((t) => t.groupProjectId);
  }

  /** A dropped copy's cards, wires and guidance are gone. */
  markViewsPurged(id: string): Promise<void> {
    return this.fileQueue('replica-tombstones', async () => {
      const items = (await this.replicaTombstones.load()).map((t) => (t.groupProjectId === id ? { ...t, viewsPurged: true } : t));
      await this.replicaTombstones.save(items);
    });
  }

  /** Catch up every copy held of `host`'s group projects, and learn of new ones. One catch-up per host at a time. */
  syncFrom(host: string): Promise<void> {
    return this.syncQueue(host, () => this.syncFromNow(host));
  }

  private async syncFromNow(host: string): Promise<void> {
    if (!this.link) return;
    await this.reconcile();
    const held = (await groupProjectRegistry.list()).filter((p) => this.isReplica(p) && p.host?.machine === host);
    const known: Record<string, number> = {};
    for (const p of held) {
      try {
        const state = await this.readHostState(p.id);
        // Request a full snapshot when boardIncarnation is missing, mismatched, rolled back, or held for replica integrity so the replica can recover once clean.
        known[p.id] = state.boardIncarnation && !state.incarnationMismatch && !this.rollbackHolds.has(p.id) && !this.replicaIntegrityHolds.has(p.id) ? state.seq : 0;
      } catch {
        // telemetry-exempt: unreadable host.json requests a fresh sync check while staying held
        known[p.id] = 0;
      }
    }
    // The answer acts only under the pairing it was asked under: each change re-checks it as it commits,
    // and an answer that outlives that pairing is dropped, leaving what is saved as it is.
    const link = this.link;
    await underPairing(host, async (pairing) => this.applySyncAnswer(host, await link.sync(host, { v: 1, known }), held, known, pairing));
  }

  private async applySyncAnswer(host: string, response: Awaited<ReturnType<GroupProjectNetworkLink['sync']>>, held: GroupProject[], known: Record<string, number>, pairing: () => boolean): Promise<void> {
    if (!pairing() || !this.link) return;
    const hostName = this.link.machineName(host);
    const listed = new Set([...response.unchanged, ...response.projects.map((p) => p.record.id)]);
    for (const tombstone of response.tombstones) {
      // Recorded whether or not a copy is held: a snapshot of it is refused from now on.
      if (!await this.recordReplicaTombstone({ groupProjectId: tombstone.groupProjectId, host, seq: tombstone.seq, at: new Date().toISOString(), kind: 'deleted' }, pairing)) return;
      if (held.some((p) => p.id === tombstone.groupProjectId)) await this.purgeReplica(tombstone.groupProjectId, `It was deleted on ${hostName || 'its host'}.`, pairing);
    }
    for (const snapshot of response.projects) {
      if (response.tombstones.some((t) => t.groupProjectId === snapshot.record.id)) continue;
      if (!pairing()) return;
      await this.applySnapshot(host, snapshot, pairing);
    }
    for (const p of held) {
      if (!listed.has(p.id) && !response.tombstones.some((t) => t.groupProjectId === p.id)) {
        if (!await this.recordReplicaTombstone({ groupProjectId: p.id, host, seq: known[p.id] ?? 0, at: new Date().toISOString(), kind: 'unshared' }, pairing)) return;
        await this.purgeReplica(p.id, `${hostName || 'Its host'} no longer shares it with your network.`, pairing);
      }
    }
    for (const id of response.unchanged) {
      if (!pairing()) return;
      if (held.some((p) => p.id === id)) await this.markSynced(id, pairing);
    }
    if (!pairing()) return;
    await this.sender.reconcileUnknown(host, staleUnless(pairing));
  }

  private async markSynced(id: string, current?: () => boolean): Promise<void> {
    await writeJsonFile(replicaStatePath(id), { version: 1, syncedAt: new Date().toISOString() } satisfies ReplicaState, { precondition: whileCurrent(current) });
  }

  /** Keep this copy as it is, with automatic delivery held until the host's board identity matches it again. */
  private async holdMismatch(id: string, { seq, boardIncarnation }: HostState, observed: string, current: () => boolean, message: string, meta: Record<string, unknown>): Promise<void> {
    const held: HostState = {
      version: 1,
      seq,
      ...(boardIncarnation !== undefined && {
        boardIncarnation,
        incarnationMismatch: { expected: boardIncarnation, observed, at: new Date().toISOString() },
      }),
    };
    await writeJsonFile(hostStatePath(id), held, { precondition: whileCurrent(current) });
    this.hostStates.set(id, held);
    appLog('core:group-project', 'warn', message, { meta: { groupProjectId: id, ...meta } });
    groupProjectRegistry.touch();
    this.emit({ groupProjectId: id, seq, part: 'record' });
  }

  /** Store the host's current state of one group project as this computer's copy. */
  private applySnapshot(host: string, snapshot: ReplicaSnapshot, current: () => boolean = () => true): Promise<void> {
    const id = snapshot.record.id;
    return this.run(id, async () => {
      if (!current()) return;
      let existingRecord: GroupProject | null = null;
      if (await groupProjectRegistry.hasRecord(id)) {
        existingRecord = await groupProjectRegistry.get(id);
        if (existingRecord && !this.isReplica(existingRecord)) {
          appLog('core:group-project', 'warn', 'Ignored a copy of a group project this computer hosts', { meta: { id, host } });
          return;
        }
      }
      if ((await this.loadTombstones()).some((t) => t.groupProjectId === id)) return;
      // A copy dropped for a delete never comes back; one dropped as unshared comes back only when shared again since.
      const dropped = (await this.replicaTombstones.load()).find((t) => t.groupProjectId === id && t.host === host);
      if (dropped && (dropped.kind === 'deleted' || snapshot.seq <= dropped.seq)) return;
      // Shared again since: its marker goes, so its cards are no longer stripped.
      if (!current()) return;
      if (dropped) await this.forgetReplicaTombstone(id, host, current);
      const { seq: _seq, hostName: _hostName, network: _network, deliveryHold: _deliveryHold, hostNotice: _hostNotice, ...record } = snapshot.record;
      let existingState: HostState;
      try {
        existingState = await this.readHostState(id);
      } catch (err) {
        // telemetry-exempt: corrupt replica host.json must fail closed without being overwritten
        appLog('core:group-project', 'error', 'Refused snapshot because replica host state could not be read', {
          meta: { groupProjectId: id, host, error: errorText(err) },
        });
        groupProjectRegistry.touch();
        return;
      }
      const previous = existingState.seq;
      const existingIncarnation = existingState.boardIncarnation;
      const incomingIncarnation = snapshot.boardIncarnation;
      const fromWrongHost = !!existingRecord?.host?.machine && existingRecord.host.machine !== host;
      if (fromWrongHost || (existingIncarnation !== undefined && incomingIncarnation === undefined)) {
        await this.holdMismatch(id, existingState, fromWrongHost ? `host:${host}` : 'missing', current,
          'Held replica group project delivery due to mismatched or missing board incarnation', { host, fromWrongHost });
        return;
      }
      // The board's authoritative host rotated boardIncarnation with a strictly newer seq (e.g. clearAll): adopt it as a clear instead of wedging.
      // A different incarnation with snapshot.seq <= previous (e.g. a host backup restore) must hold fail-closed rather than be adopted as a clear.
      const incarnationDiffers = existingIncarnation !== undefined && incomingIncarnation !== undefined && incomingIncarnation !== existingIncarnation;
      const hostCleared = incarnationDiffers && snapshot.seq > previous;
      if (!hostCleared && previous > 0 && snapshot.seq < previous) {
        this.rollbackHolds.set(id, deliveryHold('board_rollback', 'Automatic delivery is held because the host sent an older board sequence than this copy already recorded.'));
        appLog('core:group-project', 'warn', 'Held replica group project delivery due to board sequence rollback', {
          meta: { groupProjectId: id, host, previous, received: snapshot.seq },
        });
        groupProjectRegistry.touch();
        this.emit({ groupProjectId: id, seq: previous, part: 'record' });
        return;
      }
      if (incarnationDiffers && !hostCleared) {
        await this.holdMismatch(id, existingState, incomingIncarnation, current,
          'Held replica group project delivery due to non-advancing board incarnation change', { host, previous, received: snapshot.seq });
        return;
      }
      // Checked again after the registry's own wait. Bound only below, once its membership is saved too.
      const copy = await groupProjectRegistry.putReplica({ ...record, host: { machine: host } }, current);
      if (!copy) return;
      let previousMembership: GroupProjectMembership | undefined;
      try { previousMembership = await readMembershipFile(id, host); } catch (err) {
        // telemetry-exempt: unreadable old membership cannot confirm any departures
        appLog('core:group-project', 'warn', 'Could not compare replica membership; preserving unread receipts', { meta: { groupProjectId: id, error: String(err) } });
      }
      const membership = validateMembership(snapshot.membership, host);
      const departed = previousMembership ? confirmedDepartures(previousMembership, membership) : [];
      if (!current()) return;
      await writeMembershipFile(id, membership, current);
      // The copy and the membership it arrived with are accepted together: until both are saved, a
      // copy last bound under an earlier pairing stays switched off and admits no one.
      if (!current()) throw new StaleAnswerError();
      bindGroupCopy(copy);
      const { missing, invalidReason } = await getBulletinBoard(id).applyReplica(snapshot.board, current);
      // A copy missing messages the host still holds asks for everything next time.
      const seq = missing > 0 ? 0 : snapshot.seq;
      const nextIncarnation = incomingIncarnation ?? existingIncarnation;
      const nextState: HostState = { version: 1, seq, ...(nextIncarnation !== undefined && { boardIncarnation: nextIncarnation }) };
      const hadHold = !existingIncarnation || !!existingState.incarnationMismatch || this.rollbackHolds.has(id) || this.replicaIntegrityHolds.has(id);
      await writeJsonFile(hostStatePath(id), nextState, { precondition: whileCurrent(current) });
      this.hostStates.set(id, nextState);
      this.rollbackHolds.delete(id);
      if (invalidReason) {
        this.replicaIntegrityHolds.set(id, deliveryHold('invalid_post_id', invalidReason));
        groupProjectRegistry.touch();
      } else {
        this.replicaIntegrityHolds.delete(id);
      }
      if (hostCleared) {
        this.hostNotices.set(id, 'Board was cleared on the host.');
        appLog('core:group-project', 'info', 'Board was cleared on the host; adopted new board incarnation', { meta: { groupProjectId: id, host } });
        groupProjectRegistry.touch();
      } else if (hadHold && nextIncarnation && !invalidReason) {
        groupProjectRegistry.touch();
      }
      await this.markSynced(id, current);
      this.emit({ groupProjectId: id, seq: snapshot.seq, part: 'record', ...(hostCleared && { cleared: true as const }), ...(departed.length && { departed }) });
      if (invalidReason) return;
      // Each post that arrived is announced as the host's change, so this computer tells its own
      // members (#3362). Not on a first copy: its history isn't news.
      const after = hostCleared ? 0 : previous;
      const arrived = hostCleared || previous > 0
        ? [...new Set(snapshot.board.messages.map((m) => m.seq ?? 0).filter((n) => n > after))].sort((x, y) => x - y)
        : [];
      for (const seqArrived of arrived) this.emit({ groupProjectId: id, seq: seqArrived, part: 'board' });
      if (arrived.length === 0) this.emit({ groupProjectId: id, seq: snapshot.seq, part: 'board' });
    });
  }

  /** Changes whose host is gone: a sent one's outcome stays unknown, a waiting one is refused. */
  private async refusePending(pending: OutboxItem[], reason: string, fence: () => void): Promise<void> {
    fence();
    await this.sender.outbox.archiveUnknown(pending.filter(i => i.attempt !== undefined), fence);
    const waiting = pending.filter(i => i.attempt === undefined);
    for (const item of waiting) {
      fence();
      await this.sender.outbox.recordRefusal(item, reason, { assertCurrent: fence });
    }
    fence();
    await this.sender.outbox.remove(new Set(waiting.map((i) => i.id)), fence);
  }

  /** Drop this computer's copy: deleted on the host, or no longer shared. Writes waiting for it are refused, except those whose pairing ended: they stay. */
  private purgeReplica(id: string, reason: string, current: () => boolean = () => true): Promise<void> {
    // Every step checks the answer still holds after its waits, right before it writes or removes anything.
    let fence = staleUnless(current);
    return this.run(id, async () => {
      const project = await groupProjectRegistry.get(id);
      if (!project || !this.isReplica(project)) return;
      const last = await this.view(project);
      // Changes whose pairing ended stay as they are, for a person to handle.
      const pending = (await this.sender.outbox.load()).filter(i => i.groupProjectId === id && writeActive(i));
      // From here each save or removal also needs every change picked to still be active.
      fence = whileActive(pending, fence);
      await this.refusePending(pending, reason, fence);
      fence();
      // Checked again inside, after the registry's own wait, right before the record goes.
      await groupProjectRegistry.delete(id, current);
      fence();
      await groupProjectRegistry.flush();
      this.forgetHeldState(id);
      fence();
      // And again inside, after its own wait, right before the folder is removed.
      await destroyBulletinBoard(id, { current });
      appLog('core:group-project', 'info', 'Removed a copy of a network group project', { meta: { id, reason } });
      this.emit({ groupProjectId: id, seq: last.seq ?? 0, part: 'deleted', project: last });
    });
  }

  /**
   * A computer left the network (#3363). Its group projects become read-only
   * copies here, and writes waiting for it are refused (those whose pairing ended stay); its agents leave this
   * computer's network group projects.
   */
  async machineRemoved(machine: string): Promise<void> {
    const fp = machine.toLowerCase();
    for (const project of await groupProjectRegistry.list()) {
      if (this.isReplica(project) && project.host?.machine === fp) {
        const state = await this.replicaState(project.id).catch((): ReplicaState => ({ version: 1 }));
        await writeJsonFile(replicaStatePath(project.id), { ...state, hostRemoved: true } satisfies ReplicaState);
        // Changes whose pairing ended stay as they are, for a person to handle.
        const pending = (await this.sender.outbox.load()).filter(i => i.groupProjectId === project.id && writeActive(i));
        // If one of them stops being active meanwhile, nothing more is recorded or removed for them.
        const fence = whileActive(pending);
        try {
          await this.refusePending(pending, `${this.hostNameOf(project)} left your network.`, fence);
        } catch (err) {
          if (!(err instanceof StaleAnswerError)) throw err;
          appLog('core:group-project', 'info', 'Left waiting changes whose pairing ended as they are', { meta: { id: project.id } });
        }
      } else if (!this.isReplica(project) && project.scope?.reach === 'network') {
        // Its members stay listed and are kept (never deleted), switched off until a person adds them again.
        switchOffMembersOf(project.id, fp, await this.getMembership(project.id));
        for (const b of bindingManager.getAllBindings()) {
          if (b.targetKind === 'group-project' && b.targetId === project.id && parseAgentAddress(b.agentId).machine === fp) bindingManager.unbind(b.agentId, project.id);
        }
      }
    }
    groupProjectRegistry.touch();
  }

  // ── The host side ──

  /** What a network computer asked to catch up on: the network group projects hosted here. */
  async networkSnapshot(request: SyncRequest): Promise<SyncResponse> {
    await this.reconcile();
    const self = this.selfMachine();
    if (!self) return { v: 1, projects: [], unchanged: [], tombstones: [] };
    const projects: ReplicaSnapshot[] = [];
    const unchanged: string[] = [];
    for (const project of await groupProjectRegistry.list()) {
      if (this.isReplica(project) || project.scope?.reach !== 'network') continue;
      const snapshot = await this.run(project.id, async (): Promise<ReplicaSnapshot | null> => {
        const hostState = await this.ensureHostIncarnationLocked(project.id);
        const seq = hostState.seq;
        const known = request.known[project.id];
        if (known !== undefined && known > 0 && known === seq) return null;
        const since = known !== undefined && known < seq ? known : 0;
        const membership = await readMembershipFile(project.id, self);
        const board = await getBulletinBoard(project.id).replicaSince(since);
        const view = await this.view(project);
        const { network: _network, hostName: _hostName, deliveryHold: _deliveryHold, hostNotice: _hostNotice, ...record } = view;
        return {
          record: { ...record, host: { machine: self }, seq, ...(await this.scopeProjectKeyOf(project)) },
          seq,
          ...(hostState.boardIncarnation !== undefined && { boardIncarnation: hostState.boardIncarnation }),
          membership, board,
        };
      });
      if (snapshot) projects.push(snapshot);
      else unchanged.push(project.id);
    }
    const tombstones = (await this.loadTombstones())
      .filter((t) => t.host.machine === null || t.host.machine === self)
      .map((t) => ({ ...t, host: { machine: self } }));
    return { v: 1, projects, unchanged, tombstones };
  }

  private async scopeProjectKeyOf(project: GroupProject): Promise<{ scopeProjectKey?: string }> {
    if (project.scope?.level !== 'project') return {};
    const scoped = (await projectStore.list()).find((p) => p.id === (project.scope as { projectId: string }).projectId);
    if (!scoped) return {};
    try {
      return { scopeProjectKey: await agentConfig.projectKey(scoped.path) };
    } catch {
      // telemetry-exempt: without a key, other computers' projects aren't matched to it
      return {};
    }
  }

  // ── Writes from other computers ──────────────────────────────────────────

  private createRemoteWrites(): RemoteGroupWrites {
    return new RemoteGroupWrites(this, {
      run: (id, work) => this.run(id, work),
      requireProject: (id) => this.requireProject(id),
      seqOf: (id) => this.seqOf(id),
      loadTombstones: () => this.loadTombstones(),
      hostMachineOf: (project) => this.hostMachineOf(project),
      link: () => this.link,
      gate: () => this.remoteWriteGate,
      writeGeneration: () => this.writeGeneration,
    });
  }

  /** Writes from another computer in the network, applied or refused here in order. */
  applyRemoteWrites(machine: string, request: WriteRequest, authority?: GroupWriteAuthority): Promise<WriteResponse> {
    return this.remoteWrites.apply(machine, request, authority);
  }

  // ── Persistence ──────────────────────────────────────────────────────────

  flushRegistry(): Promise<void> {
    return groupProjectRegistry.flush();
  }

  flushBoards(): Promise<void> {
    return flushAllBulletinBoards();
  }

  onChange(listener: (change: GroupProjectChange) => void): () => void {
    return this.listeners.on(listener);
  }

  /** For testing: forget cached state (files are untouched). */
  _resetForTesting(): void {
    Object.assign(this, new GroupProjectHostService());
    // The other service's would write to that one.
    this.remoteWrites = this.createRemoteWrites();
    this.sender = this.createSender();
  }
}

export const groupProjectHost = new GroupProjectHostService();

// Bind migration writes to this registry's host (also when several hosts share a process in tests).
groupProjectRegistry.setMigrationHost?.(groupProjectHost);
