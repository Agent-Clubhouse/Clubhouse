/**
 * This computer's copies of group projects held by other computers: catching up with each host, holding automatic
 * delivery when a copy can't be trusted, and dropping a copy whose host deleted it or stopped sharing it.
 */
import { parseAgentAddress } from '../../shared/agent-address';
import { errorText } from '../../shared/error-text';
import { deliveryHold } from '../../shared/group-project-identity';
import type { ReplicaSnapshot } from '../../shared/group-project-network';
import type {
  GroupProject,
  GroupProjectChange,
  GroupProjectMembership,
  GroupProjectTombstone,
} from '../../shared/group-project-types';
import { keyedSerialQueue } from '../util/serial-queue';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { bindGroupCopy, switchOffMembersOf } from './group-project-bindings';
import { destroyBulletinBoard, getBulletinBoard } from './group-project-bulletin';
import type { groupProjectHost, GroupProjectNetworkLink } from './group-project-host';
import type { GroupHostStates, HostState } from './group-project-host-state';
import {
  NETWORK_STATE,
  readJsonFile,
  StaleAnswerError,
  staleUnless,
  storedList,
  whileCurrent,
  writeJsonFile,
} from './group-project-json-file';
import { readMembershipFile, validateMembership, writeMembershipFile } from './group-project-membership-file';
import { type OutboxItem, underPairing, whileActive, writeActive } from './group-project-outbox';
import { replicaStatePath, replicaTombstonesPath } from './group-project-paths';
import { groupProjectRegistry } from './group-project-registry';
import type { GroupWriteSender } from './group-project-sending';
import { confirmedDepartures } from './group-project-write-rules';
import { appLog } from './log-service';

export interface ReplicaState { version: 1; syncedAt?: string; hostRemoved?: boolean }

/** A copy this computer dropped: deleted on its host, or no longer shared as of `seq`. */
interface ReplicaTombstone { groupProjectId: string; host: string; seq: number; at: string; kind: 'deleted' | 'unshared'; viewsPurged?: boolean }

/** Tombstones are kept this long, and at most this many. */
export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const TOMBSTONE_MAX = 1000;

function validateReplicaState(value: unknown): ReplicaState {
  const v = value as Partial<ReplicaState> | null;
  if (!v || typeof v !== 'object' || v.version !== 1) throw new Error('Group project copy state is not a valid version 1 record.');
  return { version: 1, ...(typeof v.syncedAt === 'string' && { syncedAt: v.syncedAt }), ...(v.hostRemoved === true && { hostRemoved: true }) };
}

/**
 * What a host's snapshot is to the copy held here, going by the board's identity and sequence number:
 * - `next`: the same board, no older than the copy. The only one to store, with `cleared`.
 * - `cleared`: the host gave the board a new identity with a newer number, as when it clears the board.
 * - `older`: a number below the copy's, as after the host restored a backup.
 * - `other_board`: a new identity without a newer number. Never taken for a clear.
 * - `no_identity`: the copy knows the board's identity and the snapshot names none.
 */
export function judgeSnapshot(
  held: Pick<HostState, 'seq' | 'boardIncarnation'>, snapshot: Pick<ReplicaSnapshot, 'seq' | 'boardIncarnation'>,
): 'next' | 'cleared' | 'older' | 'other_board' | 'no_identity' {
  if (held.boardIncarnation !== undefined && snapshot.boardIncarnation === undefined) return 'no_identity';
  const differs = held.boardIncarnation !== undefined && snapshot.boardIncarnation !== held.boardIncarnation;
  if (differs && snapshot.seq > held.seq) return 'cleared';
  if (held.seq > 0 && snapshot.seq < held.seq) return 'older';
  return differs ? 'other_board' : 'next';
}

/** What only the host service knows. Functions, because each has to be read when it is used. */
interface HostInternals {
  link(): GroupProjectNetworkLink | null;
  sender(): GroupWriteSender;
  states(): GroupHostStates;
  /** In the group project's queue. */
  run<T>(groupProjectId: string, work: () => Promise<T>): Promise<T>;
  /** Finish or undo what a crash left half done. */
  reconcile(): Promise<void>;
  loadTombstones(): Promise<GroupProjectTombstone[]>;
  view(project: GroupProject): Promise<GroupProject>;
  emit(change: GroupProjectChange): void;
  /** What is only in memory for a group project that is going away. */
  forgetHeldState(groupProjectId: string): void;
}

export class GroupProjectCopies {
  readonly notices = new Map<string, string>();

  private dropped = storedList<ReplicaTombstone>(replicaTombstonesPath, NETWORK_STATE);

  /** Catch-up from one host, one at a time, whoever asks. */
  private syncQueue = keyedSerialQueue();

  /** Every read-modify-write of the copies' tombstones. */
  private files = keyedSerialQueue();

  constructor(private readonly host: typeof groupProjectHost, private readonly inner: HostInternals) {}

  private get link(): GroupProjectNetworkLink | null { return this.inner.link(); }

  private get states(): GroupHostStates { return this.inner.states(); }

  async state(id: string): Promise<ReplicaState> {
    return readJsonFile(replicaStatePath(id), (): ReplicaState => ({ version: 1 }), validateReplicaState);
  }

  /** Recorded before a copy is dropped, so a late answer from its host can't bring it back. */
  /** False, writing nothing, when `current` says the answer it came from no longer holds. */
  private recordReplicaTombstone(tombstone: ReplicaTombstone, current: () => boolean = () => true): Promise<boolean> {
    return this.files('replica-tombstones', async () => {
      const now = Date.now();
      const items = [...(await this.dropped.load())
        .filter((t) => !(t.groupProjectId === tombstone.groupProjectId && t.host === tombstone.host))
        .filter((t) => now - Date.parse(t.at) < TOMBSTONE_TTL_MS), tombstone].slice(-TOMBSTONE_MAX);
      if (!current()) return false;
      try {
        await this.dropped.save(items, whileCurrent(current));
      } catch (err) {
        if (err instanceof StaleAnswerError) return false;
        throw err;
      }
      return true;
    });
  }

  private forgetReplicaTombstone(id: string, host: string, current?: () => boolean): Promise<void> {
    return this.files('replica-tombstones', async () => {
      const items = (await this.dropped.load()).filter((t) => !(t.groupProjectId === id && t.host === host));
      await this.dropped.save(items, whileCurrent(current));
    });
  }

  /**
   * Every group project removed here: deleted on this computer, or a copy
   * dropped (#3363). A Canvas save naming one of them has it taken out.
   */
  async removedGroupProjectIds(): Promise<string[]> {
    const ids = new Set((await this.inner.loadTombstones()).map((t) => t.groupProjectId));
    for (const t of await this.dropped.load()) ids.add(t.groupProjectId);
    return [...ids];
  }

  /** Dropped copies whose Canvas cards and wires haven't been removed yet (a crash or failure since). */
  async pendingViewPurges(): Promise<string[]> {
    return (await this.dropped.load()).filter((t) => !t.viewsPurged).map((t) => t.groupProjectId);
  }

  /** A dropped copy's cards, wires and guidance are gone. */
  markViewsPurged(id: string): Promise<void> {
    return this.files('replica-tombstones', async () => {
      const items = (await this.dropped.load()).map((t) => (t.groupProjectId === id ? { ...t, viewsPurged: true } : t));
      await this.dropped.save(items);
    });
  }

  /** Catch up every copy held of `host`'s group projects, and learn of new ones. One catch-up per host at a time. */
  syncFrom(host: string): Promise<void> {
    return this.syncQueue(host, () => this.syncFromNow(host));
  }

  private async syncFromNow(host: string): Promise<void> {
    if (!this.link) return;
    await this.inner.reconcile();
    const held = (await groupProjectRegistry.list()).filter((p) => this.host.isReplica(p) && p.host?.machine === host);
    const known: Record<string, number> = {};
    for (const p of held) {
      try {
        const state = await this.states.read(p.id);
        // Request a full snapshot when boardIncarnation is missing, mismatched, rolled back, or held for replica integrity so the replica can recover once clean.
        known[p.id] = state.boardIncarnation && !state.incarnationMismatch && !this.states.held(p.id) ? state.seq : 0;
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
    await this.inner.sender().reconcileUnknown(host, staleUnless(pairing));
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
    await this.states.save(id, held, whileCurrent(current));
    appLog('core:group-project', 'warn', message, { meta: { groupProjectId: id, ...meta } });
    groupProjectRegistry.touch();
    this.inner.emit({ groupProjectId: id, seq, part: 'record' });
  }

  /** Store the host's current state of one group project as this computer's copy. */
  private applySnapshot(host: string, snapshot: ReplicaSnapshot, current: () => boolean = () => true): Promise<void> {
    const id = snapshot.record.id;
    return this.inner.run(id, async () => {
      if (!current()) return;
      let existingRecord: GroupProject | null = null;
      if (await groupProjectRegistry.hasRecord(id)) {
        existingRecord = await groupProjectRegistry.get(id);
        if (existingRecord && !this.host.isReplica(existingRecord)) {
          appLog('core:group-project', 'warn', 'Ignored a copy of a group project this computer hosts', { meta: { id, host } });
          return;
        }
      }
      if ((await this.inner.loadTombstones()).some((t) => t.groupProjectId === id)) return;
      // A copy dropped for a delete never comes back; one dropped as unshared comes back only when shared again since.
      const dropped = (await this.dropped.load()).find((t) => t.groupProjectId === id && t.host === host);
      if (dropped && (dropped.kind === 'deleted' || snapshot.seq <= dropped.seq)) return;
      // Shared again since: its marker goes, so its cards are no longer stripped.
      if (!current()) return;
      if (dropped) await this.forgetReplicaTombstone(id, host, current);
      const { seq: _seq, hostName: _hostName, network: _network, deliveryHold: _deliveryHold, hostNotice: _hostNotice, ...record } = snapshot.record;
      let existingState: HostState;
      try {
        existingState = await this.states.read(id);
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
      const verdict = judgeSnapshot(existingState, snapshot);
      if (fromWrongHost || verdict === 'no_identity') {
        await this.holdMismatch(id, existingState, fromWrongHost ? `host:${host}` : 'missing', current,
          'Held replica group project delivery due to mismatched or missing board incarnation', { host, fromWrongHost });
        return;
      }
      const hostCleared = verdict === 'cleared';
      if (verdict === 'older') {
        this.states.rollbackHolds.set(id, deliveryHold('board_rollback', 'Automatic delivery is held because the host sent an older board sequence than this copy already recorded.'));
        appLog('core:group-project', 'warn', 'Held replica group project delivery due to board sequence rollback', {
          meta: { groupProjectId: id, host, previous, received: snapshot.seq },
        });
        groupProjectRegistry.touch();
        this.inner.emit({ groupProjectId: id, seq: previous, part: 'record' });
        return;
      }
      if (verdict === 'other_board') {
        await this.holdMismatch(id, existingState, incomingIncarnation!, current,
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
      const hadHold = !existingIncarnation || !!existingState.incarnationMismatch || !!this.states.held(id);
      await this.states.save(id, nextState, whileCurrent(current));
      this.states.rollbackHolds.delete(id);
      if (invalidReason) {
        this.states.integrityHolds.set(id, deliveryHold('invalid_post_id', invalidReason));
        groupProjectRegistry.touch();
      } else {
        this.states.integrityHolds.delete(id);
      }
      if (hostCleared) {
        this.notices.set(id, 'Board was cleared on the host.');
        appLog('core:group-project', 'info', 'Board was cleared on the host; adopted new board incarnation', { meta: { groupProjectId: id, host } });
        groupProjectRegistry.touch();
      } else if (hadHold && nextIncarnation && !invalidReason) {
        groupProjectRegistry.touch();
      }
      await this.markSynced(id, current);
      this.inner.emit({ groupProjectId: id, seq: snapshot.seq, part: 'record', ...(hostCleared && { cleared: true as const }), ...(departed.length && { departed }) });
      if (invalidReason) return;
      // Each post that arrived is announced as the host's change, so this computer tells its own
      // members (#3362). Not on a first copy: its history isn't news.
      const after = hostCleared ? 0 : previous;
      const arrived = hostCleared || previous > 0
        ? [...new Set(snapshot.board.messages.map((m) => m.seq ?? 0).filter((n) => n > after))].sort((x, y) => x - y)
        : [];
      for (const seqArrived of arrived) this.inner.emit({ groupProjectId: id, seq: seqArrived, part: 'board' });
      if (arrived.length === 0) this.inner.emit({ groupProjectId: id, seq: snapshot.seq, part: 'board' });
    });
  }

  /** Changes whose host is gone: a sent one's outcome stays unknown, a waiting one is refused. */
  private async refusePending(pending: OutboxItem[], reason: string, fence: () => void): Promise<void> {
    fence();
    await this.inner.sender().outbox.archiveUnknown(pending.filter(i => i.attempt !== undefined), fence);
    const waiting = pending.filter(i => i.attempt === undefined);
    for (const item of waiting) {
      fence();
      await this.inner.sender().outbox.recordRefusal(item, reason, { assertCurrent: fence });
    }
    fence();
    await this.inner.sender().outbox.remove(new Set(waiting.map((i) => i.id)), fence);
  }

  /** Drop this computer's copy: deleted on the host, or no longer shared. Writes waiting for it are refused, except those whose pairing ended: they stay. */
  private purgeReplica(id: string, reason: string, current: () => boolean = () => true): Promise<void> {
    // Every step checks the answer still holds after its waits, right before it writes or removes anything.
    let fence = staleUnless(current);
    return this.inner.run(id, async () => {
      const project = await groupProjectRegistry.get(id);
      if (!project || !this.host.isReplica(project)) return;
      const last = await this.inner.view(project);
      // Changes whose pairing ended stay as they are, for a person to handle.
      const pending = (await this.inner.sender().outbox.load()).filter(i => i.groupProjectId === id && writeActive(i));
      // From here each save or removal also needs every change picked to still be active.
      fence = whileActive(pending, fence);
      await this.refusePending(pending, reason, fence);
      fence();
      // Checked again inside, after the registry's own wait, right before the record goes.
      await groupProjectRegistry.delete(id, current);
      fence();
      await groupProjectRegistry.flush();
      this.inner.forgetHeldState(id);
      fence();
      // And again inside, after its own wait, right before the folder is removed.
      await destroyBulletinBoard(id, { current });
      // Read again before its folder went, it would come back.
      this.inner.forgetHeldState(id);
      appLog('core:group-project', 'info', 'Removed a copy of a network group project', { meta: { id, reason } });
      this.inner.emit({ groupProjectId: id, seq: last.seq ?? 0, part: 'deleted', project: last });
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
      if (this.host.isReplica(project) && project.host?.machine === fp) {
        const state = await this.state(project.id).catch((): ReplicaState => ({ version: 1 }));
        await writeJsonFile(replicaStatePath(project.id), { ...state, hostRemoved: true } satisfies ReplicaState);
        // Changes whose pairing ended stay as they are, for a person to handle.
        const pending = (await this.inner.sender().outbox.load()).filter(i => i.groupProjectId === project.id && writeActive(i));
        // If one of them stops being active meanwhile, nothing more is recorded or removed for them.
        const fence = whileActive(pending);
        try {
          await this.refusePending(pending, `${this.host.hostNameOf(project)} left your network.`, fence);
        } catch (err) {
          if (!(err instanceof StaleAnswerError)) throw err;
          appLog('core:group-project', 'info', 'Left waiting changes whose pairing ended as they are', { meta: { id: project.id } });
        }
      } else if (!this.host.isReplica(project) && project.scope?.reach === 'network') {
        // Its members stay listed and are kept (never deleted), switched off until a person adds them again.
        switchOffMembersOf(project.id, fp, await this.host.getMembership(project.id));
        for (const b of bindingManager.getAllBindings()) {
          if (b.targetKind === 'group-project' && b.targetId === project.id && parseAgentAddress(b.agentId).machine === fp) bindingManager.unbind(b.agentId, project.id);
        }
      }
    }
    groupProjectRegistry.touch();
  }
}
