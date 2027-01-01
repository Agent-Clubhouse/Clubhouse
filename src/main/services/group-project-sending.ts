/**
 * Sends the changes made here to group projects held by other computers: at once when the host is connected, otherwise
 * when it is back, in the order they were made and never twice.
 */
import { createHash, randomUUID } from 'crypto';
import { parseAgentAddress } from '../../shared/agent-address';
import { canonical } from '../../shared/canonical';
import { canonicalMemberAddress } from '../../shared/group-project-members';
import {
  changesDefaultTools,
  isEmptyPatch,
  type MemberSwitchChange,
  qualifyQueuedPatch,
  type QueuedWrite,
  type WriteAuthor,
  type WriteOp,
  type WriteResponse,
  type WriteResult,
} from '../../shared/group-project-network';
import { knownGroupProjectTools } from '../../shared/group-project-permissions';
import {
  type BulletinMessage,
  GROUP_SAVED_ON_HOST_MESSAGE,
  type GroupProject,
  type GroupProjectMembership,
  type GroupProjectOperation,
  type GroupProjectOperations,
} from '../../shared/group-project-types';
import { keyedSerialQueue } from '../util/serial-queue';
import { ControlRequestError } from './annex-control';
import { getBulletinBoard, normalizeChannelName } from './group-project-bulletin';
import type { ReplicaState } from './group-project-copies';
import type { groupProjectHost, GroupProjectNetworkLink } from './group-project-host';
import { GroupProjectHostError, outcomeUnknown } from './group-project-host-error';
import { StaleAnswerError, staleUnless } from './group-project-json-file';
import { KeptTools } from './group-project-kept-tools';
import { noteLocalGroupRequest, noteLocalGroupRequestResult } from './group-project-local-origin';
import { readMembershipFile } from './group-project-membership-file';
import {
  GroupWriteOutbox,
  OPERATION_SECTION,
  OPERATIONS_SETTLED_TTL_MS,
  type OutboxAttempt,
  type OutboxItem,
  underPairing,
  UNKNOWN_WRITE,
  whileActive,
  writeActive,
} from './group-project-outbox';
import { assertGroupProjectId } from './group-project-paths';
import { groupProjectRegistry } from './group-project-registry';
import {
  changesSwitches,
  forwardedMessageId,
  ownToolList,
  refusalReason,
  sentTogether,
  switchChanges,
  turnedOff,
  writeLane,
} from './group-project-write-rules';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { bindCreatedRecords, capturePairing, remotePeers } from './pairing-bindings';

const HOST_SUPPORT_TTL_MS = 60_000;
interface HostSupport { at: number; supported: boolean }

const OUTBOX_MAX_PER_PROJECT = 200;
const OUTBOX_MAX_TOTAL = 1000;
const OUTBOX_EXPIRY_MS = 24 * 60 * 60 * 1000;
const FLUSH_BATCH = 20;

/** The most waiting changes one status read lists; the rest are counted. */
const OPERATIONS_QUEUED_READ_MAX = 50;
const OPERATIONS_SETTLED_READ_MAX = 20;

// Explicit wire fields: private send provenance must never leave this store.
const stripHost = (item: OutboxItem): QueuedWrite => ({ id: item.id, groupProjectId: item.groupProjectId, queuedAt: item.queuedAt, author: item.author, write: item.write });

/** What only the host service knows. Functions, because each has to be read when it is used. */
interface HostInternals {
  link(): GroupProjectNetworkLink | null;
  replicaFor(groupProjectId: string): Promise<GroupProject | null>;
  replicaState(groupProjectId: string): Promise<ReplicaState>;
  hostMachineOf(project: GroupProject): string | null;
  seqOf(groupProjectId: string): Promise<number>;
  agentFacts(): Promise<Map<string, { projectId: string; name?: string }>>;
}

export class GroupWriteSender {
  /** What this computer last learned each host takes, by machine. Asked again after a reconnect. */
  private hostSupport = { memberTools: new Map<string, HostSupport>(), defaultTools: new Map<string, HostSupport>() };
  /** Forwarding and flushing to one host, in order (#3363). */
  private hostQueue = keyedSerialQueue();
  private readonly keptTools = new KeptTools();
  readonly outbox = new GroupWriteOutbox(this.keptTools, (refusal) => this.link?.notifyRefusal?.(refusal));

  constructor(private readonly host: typeof groupProjectHost, private readonly inner: HostInternals) {}

  private get link(): GroupProjectNetworkLink | null { return this.inner.link(); }

  /** Only a caller that explicitly represents the person may author a person write. */
  replicaAuthor(author?: WriteAuthor): WriteAuthor {
    if (!author || (!author.agentId && author.label !== 'user')) {
      throw new GroupProjectHostError('invalid', 'A replica change needs an explicit agent or person author.');
    }
    if (author.agentId !== undefined) {
      const parsed = parseAgentAddress(author.agentId);
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(parsed.agentId) || (parsed.machine && parsed.machine !== this.host.selfMachine())) {
        throw new GroupProjectHostError('invalid', 'An agent author must belong to this computer.');
      }
    }
    return author;
  }

  /**
   * A write on a copy goes to its host: at once when the host is connected and
   * nothing waits before it, otherwise into the queue for when it's back. One
   * decision at a time per host, so writes reach it in the order they were made.
   */
  async forward<T>(project: GroupProject, write: WriteOp, author: WriteAuthor, applied: (result: unknown) => T, queued: (item: OutboxItem) => T): Promise<T> {
    const id = randomUUID();
    // Whether the change was saved to send, or recorded: until then there is no change to name.
    const admission = { admitted: false };
    try {
      return await this.forwardAs(id, admission, project, write, author, applied, queued);
    } catch (err) {
      // telemetry-exempt: rethrown, naming the change as the change list does
      throw err instanceof Error && admission.admitted ? Object.assign(err, { operationId: id }) : err;
    }
  }

  /**
   * A member's switch changes from this copy that its host hasn't confirmed, from
   * the saved queue, so a restart doesn't lose them. `waiting`: not sent yet.
   * `unconfirmed`: sent, with no answer to go by.
   */
  async unansweredSwitchChanges(id: string, address: string): Promise<{ waiting: string[]; unconfirmed: string[] }> {
    const replica = await this.inner.replicaFor(id);
    if (!replica) return { waiting: [], unconfirmed: [] };
    const hostMachine = this.inner.hostMachineOf(replica);
    const items = (await this.outbox.load()).filter((item) => item.groupProjectId === id
      && switchChanges(item.write).some(([member]) => canonicalMemberAddress(member, hostMachine) === address));
    return {
      waiting: items.filter((item) => item.attempt === undefined).map((item) => item.id),
      unconfirmed: items.filter((item) => item.attempt !== undefined).map((item) => item.id),
    };
  }

  private async forwardAs<T>(id: string, admission: { admitted: boolean }, project: GroupProject, write: WriteOp, author: WriteAuthor, applied: (result: unknown) => T, queued: (item: OutboxItem) => T): Promise<T> {
    const host = project.host!.machine!;
    const item: OutboxItem = {
      id, host, groupProjectId: project.id, author: structuredClone(author), queuedAt: new Date().toISOString(), write: structuredClone(write),
    };
    if (write.op === 'post') {
      noteLocalGroupRequest(item.id, forwardedMessageId(this.host.selfMachine(), item));
    }
    const replica = await this.inner.replicaState(project.id).catch((): ReplicaState => ({ version: 1 }));
    if (replica.hostRemoved || (this.link && !this.link.isMember(host))) {
      const reason = `${this.host.hostNameOf(project)} left your network. This group project is read-only here.`;
      admission.admitted = await this.outbox.settle(item, { status: 'refused', reason });
      throw new GroupProjectHostError('read_only', reason);
    }
    let outcome: { result?: WriteResult };
    // Sent only under the pairing with its host now; see sendClaimed.
    const pairing = capturePairing(host);
    const fence = staleUnless(pairing);
    // Once the outcome is recorded, a tidy-up the ended pairing stops is left for a later flush.
    const unlessStale = (err: unknown): void => { if (!(err instanceof StaleAnswerError)) throw err; };
    try {
      outcome = await this.hostQueue(host, async (): Promise<{ result?: WriteResult }> => {
        // An explicit new person edit is a new intent, not a retry of an unknown operation. A change
        // whose pairing ended holds its lane for every later change in it, a person's included: never overtaken.
        const waiting = (await this.outbox.load()).some((i) => i.host === host && writeLane(i) === writeLane(item)
          && (!writeActive(i) || !(i.attempt !== undefined && !item.author.agentId && item.author.label === 'user')));
        try { await this.enqueue(project, item, pairing); } catch (err) {
          // The pairing the change was made under ended before it was saved: not queued, not sent.
          if (err instanceof StaleAnswerError) {
            await this.keptTools.keepSwitches(item, false);
            throw new GroupProjectHostError('refused', refusalReason(item.write, `Not sent: the pairing with ${this.host.hostNameOf(project)} changed before this change was saved.`));
          }
          // A save that failed may still have been written.
          admission.admitted = await this.outbox.load().then((items) => items.some((i) => i.id === item.id), () => true);
          throw err;
        }
        admission.admitted = true;
        if (this.link?.connected(host) && !waiting) {
          const sent = await this.sendClaimed(host, [item], pairing);
          // Answered under a pairing that has since ended: it may have been received, so it stays unknown.
          if (!sent.notSent && !pairing()) throw outcomeUnknown();
          const result = sent.response?.results.find((r) => r.id === item.id);
          if (!result) {
            if (!sent.notSent) throw outcomeUnknown();
            return {};
          }
          if (result.status === 'needs_approval') await this.outbox.clearAttempts([item], fence);
          return { result };
        }
        return {};
      });
    } catch (err) {
      if (err instanceof StaleAnswerError) throw outcomeUnknown();
      // telemetry-exempt: a full queue is the answer, shown to the author as a refusal
      if (err instanceof GroupProjectHostError && err.code === 'queue_full') admission.admitted = await this.outbox.settle(item, { status: 'refused', reason: err.message });
      throw err;
    }
    // From here the answer is recorded only while that pairing holds; once it ends the write keeps its claim, unknown.
    if (outcome.result && !pairing()) throw outcomeUnknown();
    if (outcome.result?.status === 'applied') {
      if (write.op === 'post') noteLocalGroupRequestResult(item.id, project.id, (outcome.result.result as BulletinMessage).id);
      let unrecorded = false;
      try {
        if (await this.outbox.settle(item, { status: 'applied' }, fence)) await this.outbox.remove(new Set([item.id]), fence).catch(unlessStale);
        else if (!pairing()) throw outcomeUnknown();
        if (item.unattributed?.length) await this.outbox.recordRefusal(item, `A saved change for ${item.unattributed.join(', ')} couldn't be applied: it wasn't clear which computer's agent it was for.`, { settle: false, assertCurrent: fence }).catch(unlessStale);
      } catch (err) {
        // telemetry-exempt: logged, and thrown below as saved on the host
        if (err instanceof GroupProjectHostError && err.code === 'outcome_unknown') throw err;
        logFailure('core:group-project', 'The host applied a change this copy could not record', err, { id: project.id });
        unrecorded = true;
      }
      await this.host.syncFrom(host).catch((err: unknown) => {
        // telemetry-exempt: the copy catches up on the host's next notice
        logFailure('core:group-project', 'Could not catch up after a write', err, { id: project.id });
      });
      // The host has it, so this is never "not saved" (#5096).
      if (unrecorded) throw outcomeUnknown(GROUP_SAVED_ON_HOST_MESSAGE);
      return applied(outcome.result.result);
    }
    if (outcome.result?.status === 'refused') {
      const reason = refusalReason(item.write, outcome.result.reason);
      if (await this.outbox.settle(item, { status: 'refused', reason }, fence)) await this.outbox.remove(new Set([item.id]), fence).catch(unlessStale);
      else if (!pairing()) throw outcomeUnknown();
      const verb = changesSwitches(item.write) ? 'didn’t take' : 'refused';
      throw new GroupProjectHostError('refused', `${this.host.hostNameOf(project)} ${verb} this change: ${reason}`);
    }
    groupProjectRegistry.touch();
    this.outbox.emitOperations(project.id);
    if (this.outbox.settled.cached()?.some(operation => operation.id === item.id && operation.outcome.status === 'unknown')) throw outcomeUnknown();
    return queued(item);
  }

  /**
   * A group project's changes made here: those waiting for its host (the
   * outbox), and those answered in the last hour. Bounded, newest last.
   */
  async operations(id: string): Promise<GroupProjectOperations> {
    assertGroupProjectId(id);
    const project = await groupProjectRegistry.get(id);
    const waitingFor = project && this.host.isReplica(project) ? this.host.hostNameOf(project) : 'its host';
    const answered = new Set((await this.outbox.settled.load()).map((op) => op.id));
    const outbox = (await this.outbox.load()).filter((i) => i.groupProjectId === id && !answered.has(i.id));
    // What a waiting change waits for: a change whose pairing with its host ended is never sent under a
    // new one, and the later changes in its lane wait behind it, in order.
    const held = new Set<string>();
    const waitsFor = new Map<string, string>();
    for (const i of outbox) {
      const lane = writeLane(i);
      if (held.has(lane)) waitsFor.set(i.id, `an earlier change for ${waitingFor}`);
      else if (!writeActive(i)) { held.add(lane); waitsFor.set(i.id, `a person's decision (its pairing with ${waitingFor} ended)`); }
    }
    const queued = outbox
      .filter((i) => OPERATION_SECTION[i.write.op] || i.attempt !== undefined)
      .map((i): GroupProjectOperation => ({
        id: i.id, groupProjectId: id, op: i.write.op, section: OPERATION_SECTION[i.write.op] ?? 'details', author: i.author, since: i.queuedAt,
        outcome: i.attempt !== undefined ? { status: 'unknown', since: i.queuedAt, reason: UNKNOWN_WRITE } : { status: 'queued', waitingFor: waitsFor.get(i.id) ?? waitingFor, since: i.queuedAt },
      }));
    const now = Date.now();
    const settled = (await this.outbox.settled.load())
      .filter((op) => op.groupProjectId === id && (OPERATION_SECTION[op.op as WriteOp['op']] || op.outcome.status === 'unknown') && now - Date.parse(op.settledAt!) < OPERATIONS_SETTLED_TTL_MS)
      .slice(-OPERATIONS_SETTLED_READ_MAX);
    const keptOff = project && this.host.isReplica(project) ? await this.keptOffHere(project) : [];
    return {
      operations: [...queued.slice(-OPERATIONS_QUEUED_READ_MAX), ...settled], omittedQueued: Math.max(0, queued.length - OPERATIONS_QUEUED_READ_MAX),
      ...(keptOff.length > 0 && { keptOff }),
    };
  }

  /** The tools off on this copy only: kept off here, and not off in the host's record. */
  private async keptOffHere(project: GroupProject): Promise<NonNullable<GroupProjectOperations['keptOff']>> {
    const kept = (await this.keptTools.load()).filter((entry) => entry.groupProjectId === project.id);
    if (kept.length === 0) return [];
    const recorded = (await this.host.getMembership(project.id)).disabledTools ?? {};
    return kept.flatMap((entry) => {
      const agentId = this.host.localAgentId(project, entry.address);
      const tools = entry.tools.filter((tool) => !recorded[entry.address]?.includes(tool));
      return agentId && tools.length > 0 ? [{ agentId, tools, host: this.host.hostNameOf(project) }] : [];
    });
  }

  /**
   * A turn-on the host applied is no longer off for the member, so the changes
   * waiting behind it stop sending it as off, up to one that turns it off again.
   * Only changes never sent are edited: a sent one keeps its payload. One save,
   * made only while `current` holds.
   */
  private async releaseHeld(batch: OutboxItem[], results: readonly WriteResult[], current: () => void): Promise<void> {
    const turnedOn = results.flatMap((result) => {
      const item = batch.find((entry) => entry.id === result.id);
      if (result.status !== 'applied' || !item) return [];
      return switchChanges(item.write).flatMap(([address, change]) => ('list' in change || change.on.length === 0 ? [] : [{ item, address, tools: change.on }]));
    });
    const dropped = (items: readonly OutboxItem[]): OutboxItem[] | undefined => {
      const next = [...items];
      let changed = false;
      for (const { item, address, tools } of turnedOn) {
        const from = next.findIndex((entry) => entry.id === item.id);
        if (from < 0) continue;
        const on = new Set(tools);
        for (let index = from + 1; index < next.length; index++) {
          const entry = next[index];
          if (entry.groupProjectId !== item.groupProjectId || entry.write.op !== 'membership') continue;
          const later = entry.write.patch.memberTools?.[address];
          if (!later) continue;
          const held = later.held?.filter((tool) => !on.has(tool));
          for (const tool of later.off) on.delete(tool);
          if (!held || held.length === later.held!.length || entry.attempt !== undefined || entry.membershipQualified || !writeActive(entry)) continue;
          const { held: _held, ...rest } = later;
          const memberTools = { ...entry.write.patch.memberTools, [address]: held.length > 0 ? { ...rest, held } : rest };
          next[index] = { ...entry, write: { ...entry.write, patch: { ...entry.write.patch, memberTools } } };
          changed = true;
        }
      }
      return changed ? next : undefined;
    };
    // Worked out before the lock and again under it. Nothing to change, nothing saved:
    // a failed save would leave the answer unknown.
    if (!dropped(await this.outbox.load())) return;
    await this.outbox.edit((items) => {
      const next = dropped(items);
      return { items: next ?? items, result: undefined, unchanged: !next };
    }, current);
  }

  /**
   * What is off for a member on this copy beyond the host's record: what changes
   * still waiting for the host turn off, what the host applied that the copy
   * hasn't caught up with, and what is kept off here because the host didn't
   * take a change. Only turn-offs: none of them turns anything on.
   */
  async localDisabledTools(id: string, address: string): Promise<string[]> {
    assertGroupProjectId(id);
    // An unknown outcome is still waiting: the host may yet turn them off.
    const answered = new Set((await this.outbox.settled.load()).filter((op) => op.outcome.status !== 'unknown').map((op) => op.id));
    const off = new Set<string>();
    for (const item of await this.outbox.load()) {
      if (item.groupProjectId !== id || answered.has(item.id)) continue;
      for (const [member, change] of switchChanges(item.write)) if (member === address) for (const tool of turnedOff(change)) off.add(tool);
    }
    const synced = await this.inner.seqOf(id);
    for (const entry of await this.keptTools.loadAccepted()) {
      if (entry.groupProjectId === id && entry.address === address && entry.seq > synced) for (const tool of entry.tools) off.add(tool);
    }
    for (const entry of await this.keptTools.load()) if (entry.groupProjectId === id && entry.address === address) for (const tool of entry.tools) off.add(tool);
    return [...off];
  }

  /** What default changes still waiting for the host turn off on this copy; undefined when none wait. */
  async waitingDefaultToolsOff(id: string): Promise<string[] | undefined> {
    assertGroupProjectId(id);
    const answered = new Set((await this.outbox.settled.load()).filter((op) => op.outcome.status !== 'unknown').map((op) => op.id));
    const changes = (await this.outbox.load()).flatMap((item) => (
      item.groupProjectId === id && !answered.has(item.id) && item.write.op === 'update' && item.write.fields.defaultTools ? [item.write.fields.defaultTools] : []));
    return changes.length > 0 ? knownGroupProjectTools([...new Set(changes.flatMap((change) => change.off))]) : undefined;
  }

  /**
   * What a member of this copy has off now, to send with its change: its
   * connection's list and what is queued or kept off here, less what this change
   * turns on. An earlier turn-on still waiting is only a request, so its tool is
   * included; see releaseHeld for when the host accepts it. Refuses when that
   * can't be read.
   */
  async heldTools(id: string, address: string, connection: readonly string[], on: readonly string[]): Promise<string[]> {
    try {
      const off = new Set([...connection, ...await this.localDisabledTools(id, address)]);
      return knownGroupProjectTools([...off].filter((tool) => !on.includes(tool)));
    } catch (err) {
      // telemetry-exempt: logged; the change is refused and nothing is sent
      appLog('core:group-project', 'warn', 'Could not read what is off for a member, so its change was not sent', { meta: { groupProjectId: id, error: String(err) } });
      throw new GroupProjectHostError('refused', 'This computer can’t read what is off for this member, so the change wasn’t sent.');
    }
  }

  /**
   * The changes to send for members whose switches differ from the record, or are
   * being set. Turn-ons are only the ones asked for: what a list leaves out says
   * nothing, since it may be older than the host's record or defaults.
   */
  memberToolChanges(
    project: GroupProject, current: GroupProjectMembership, next: GroupProjectMembership,
    switchesFor: string | undefined, turnOn: readonly string[] = [],
  ): Record<string, MemberSwitchChange> | undefined {
    const hostMachine = this.inner.hostMachineOf(project);
    const members = Object.keys(next.disabledTools ?? {}).map((key) => canonicalMemberAddress(key, hostMachine));
    const out: Record<string, MemberSwitchChange> = {};
    for (const address of new Set([...members, ...(switchesFor ? [switchesFor] : [])])) {
      // A switch being set means that list exactly; otherwise off under any spelling of a member is off.
      const wanted = address === switchesFor ? next.disabledTools?.[address] : ownToolList(next, address, hostMachine);
      if (!wanted) continue;
      const own = ownToolList(current, address, hostMachine);
      const off = own ? wanted.filter((tool) => !own.includes(tool)) : [...wanted];
      const on = address === switchesFor ? [...new Set(turnOn)].filter((tool) => !wanted.includes(tool)) : [];
      if (!own || off.length > 0 || on.length > 0) out[address] = { off, on };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  forgetHostSupport(machine: string): void {
    for (const answers of Object.values(this.hostSupport)) answers.delete(machine.toLowerCase());
  }

  /** For a copy: whether its host applies per-member tool changes; null when this isn't a copy or it can't be asked now. */
  async hostTakesMemberTools(id: string): Promise<boolean | null> {
    const host = (await this.inner.replicaFor(id))?.host?.machine;
    return host && this.link?.connected(host) ? this.hostTakes('memberTools', host) : null;
  }

  /** Whether the host at `machine` applies per-member tool changes, or merges per-tool default changes; null when it couldn't be asked. */
  private async hostTakes(what: 'memberTools' | 'defaultTools', machine: string): Promise<boolean | null> {
    const known = this.hostSupport[what].get(machine);
    if (known && Date.now() - known.at < HOST_SUPPORT_TTL_MS) return known.supported;
    const supported = what === 'memberTools' ? await this.link?.memberToolsSupport(machine) ?? null
      : this.link?.defaultToolsSupport ? await this.link.defaultToolsSupport(machine) : false;
    if (supported !== null) this.hostSupport[what].set(machine, { at: Date.now(), supported });
    return supported;
  }

  private olderHostReason(machine: string, restSaved = false): string {
    const name = this.link?.machineName(machine) || 'its host';
    const what = restSaved ? 'the tool switches in this change. The rest of it was saved there' : 'this change';
    return `${name} runs an older Clubhouse that can’t take ${what}. Update Clubhouse on ${name}.`;
  }

  /** Human main-window bookkeeping only. This never authorizes or dispatches a write. */
  async dismissUnknown(id: string, operationId: string, current: () => void): Promise<boolean> {
    if (typeof current !== 'function') throw new Error('group_write_status_human_window_required');
    current(); assertGroupProjectId(id);
    return this.hostQueue('dismiss:' + id, async () => {
      current();
      const item = (await this.outbox.load()).find(entry => entry.groupProjectId === id && entry.id === operationId && entry.attempt !== undefined);
      current();
      if (!item) return false;
      await this.outbox.archiveUnknown([item], current);
      return true;
    });
  }

  /**
   * `pairing`: the pairing with its host when the change was made. The change is bound to it, never to one
   * that began while it waited: checked when it is bound and again right before it is saved.
   */
  private enqueue(project: GroupProject, item: OutboxItem, pairing: () => boolean): Promise<void> {
    const fence = staleUnless(pairing);
    return this.outbox.edit((items) => {
      const unsent = items.filter(item => item.attempt === undefined);
      if (unsent.length >= OUTBOX_MAX_TOTAL || unsent.filter((i) => i.groupProjectId === project.id).length >= OUTBOX_MAX_PER_PROJECT) {
        throw new GroupProjectHostError('queue_full', `Too many changes are waiting for ${this.host.hostNameOf(project)}. Try again when it's back.`);
      }
      // Bound to the pairing with its host, still the one it was made under. Fails closed: a write that can't be bound isn't queued.
      fence();
      bindCreatedRecords('group-write', [{ key: item.id, peers: remotePeers([item.host]) }]);
      return { items: [...items, item], result: undefined };
    }, fence);
  }

  /** The durable claim precedes BOTH send paths. Transport exceptions never prove non-dispatch. */
  private async sendClaimed(host: string, batch: OutboxItem[], pairing: () => boolean = () => true): Promise<{ response?: WriteResponse; notSent: boolean }> {
    // Freeze qualification before dispatch, including legacy outbox entries. A pending
    // approval must always see precisely the payload used on its first attempt.
    for (const item of batch) {
      if (item.write.op !== 'membership' || item.membershipQualified) continue;
      const qualified = await this.qualifiedForReplay(stripHost(item));
      item.write = qualified.item.write;
      item.membershipQualified = true;
      item.unattributed = qualified.unattributed;
    }
    const link = this.link, sourceMachine = this.host.selfMachine();
    if (!link || !sourceMachine) return { notSent: true };
    // A change to a member's switches, or per tool to the defaults, goes only to a host that applies it as one.
    const refused: WriteResult[] = [];
    for (const [needs, takes] of [
      [changesSwitches, 'memberTools'],
      [(write: WriteOp) => write.op === 'update' && changesDefaultTools(write.fields), 'defaultTools'],
    ] as const) {
      if (!batch.some((item) => needs(item.write))) continue;
      const supported = await this.hostTakes(takes, host);
      // Not known yet: everything waits, in order.
      if (supported === null) return { notSent: true };
      if (supported) continue;
      refused.push(...batch.filter((item) => needs(item.write)).map((item): WriteResult => ({ id: item.id, status: 'refused', reason: this.olderHostReason(host) })));
      batch = batch.filter((item) => !needs(item.write));
      if (batch.length === 0) return { response: { v: 1, results: refused }, notSent: false };
    }
    const writes = batch.map(stripHost);
    const ids = new Set(batch.map(item => item.id));
    const attempt: OutboxAttempt = { version: 1, batchId: randomUUID(), since: new Date().toISOString(),
      sourceMachine, host, payloadHash: createHash('sha256').update(canonical(writes)).digest('hex') };
    try {
      await this.outbox.edit(items => ({ items: items.map(item => ids.has(item.id) ? { ...item, ...batch.find(entry => entry.id === item.id)!, attempt } : item), result: undefined }));
    } catch {
      // telemetry-exempt: no transport ran, but a committed attempt must remain
      // unknown. Only an authoritative reload proving each original item unclaimed
      // may report queued; an unavailable file must not resurrect the stale cache.
      try {
        const stored = await this.outbox.load();
        return { notSent: batch.every(item => stored.some(entry => entry.id === item.id && entry.attempt === undefined)) };
      } catch {
        // telemetry-exempt: the original durable intent remains uncertain, not failed.
        return { notSent: false };
      }
    }
    for (const item of batch) this.outbox.emitOperations(item.groupProjectId);
    try {
      if (this.link !== link || !link.connected(host) || !link.isMember(host)) { await this.outbox.clearAttempts(batch); return { notSent: true }; }
      // Checked last, right before the call: from here to the request leaving, both routes run
      // without waiting. A write whose pairing ended is not sent; it goes back to waiting, still
      // bound to that pairing, so a new pairing never sends it.
      if (!pairing() || !batch.every((item) => writeActive(item))) { await this.outbox.clearAttempts(batch); return { notSent: true }; }
      const response = await link.sendWrites(host, writes);
      // A host that dropped the changes (an older one after all) didn't take them, whatever it answered.
      const results = response.results.map((result): WriteResult => {
        const sent = batch.find((item) => item.id === result.id)?.write;
        if (!sent || result.status !== 'applied') return result;
        const took = result.result as { memberTools?: unknown; heldTools?: unknown; defaultTools?: unknown } | undefined;
        // `rest`: it did take what the change had besides switches.
        const dropped = (rest: boolean): WriteResult => ({ id: result.id, status: 'refused', reason: this.olderHostReason(host, rest) });
        const held = sent.op === 'membership' && Object.values(sent.patch.memberTools ?? {}).some((change) => change.held);
        if (sent.op === 'membership' && sent.patch.memberTools !== undefined && (took?.memberTools !== 1 || (held && took.heldTools !== 1))) {
          return dropped(!isEmptyPatch({ ...sent.patch, memberTools: undefined }));
        }
        if (sent.op === 'update' && sent.fields.defaultTools !== undefined && took?.defaultTools !== 1) return dropped(Object.keys(sent.fields).length > 1);
        return result;
      });
      // If this can't be saved the writes stay in the outbox, their outcome unknown here.
      if (pairing()) {
        await this.keptTools.keepAccepted(batch, results, (id) => this.inner.seqOf(id));
        await this.releaseHeld(batch, results, staleUnless(pairing));
      }
      return { response: { v: 1, results: [...refused, ...results] }, notSent: false };
    } catch (error) {
      // telemetry-exempt: the writes stay in the outbox; outcome unknown is the answer
      // Only the transport's explicit non-dispatch proof can make this queued again.
      if (error instanceof ControlRequestError && !error.indeterminate) { await this.outbox.clearAttempts(batch); return { notSent: true }; }
      return { notSent: false };
    }
  }

  /**
   * Flush definitely unsent operations only. Interrupted claims remain unknown across reconnect and restart.
   * `onlyIfChanged`: the registry is announced only when the queue changed, for the periodic pass (#4435).
   */
  flushOutbox(host: string, options: { onlyIfChanged?: boolean } = {}): Promise<void> {
    const queued = async () => (await this.outbox.load()).filter((i) => i.host === host).map((i) => `${i.id}:${i.attempt !== undefined}`).join();
    return this.hostQueue(host, async () => {
      const before = options.onlyIfChanged ? await queued() : undefined;
      await underPairing(host, (pairing, fence) => this.flushOutboxUnder(host, pairing, fence));
      if (before === undefined || before !== await queued()) groupProjectRegistry.touch();
    }).then(() => this.host.syncFrom(host));
  }

  /** Refuse what has waited more than a day for a host that is still away; a flush does this itself (#4435). */
  expireOutbox(host: string): Promise<void> {
    return this.hostQueue(host, async () => {
      if (await underPairing(host, (_pairing, fence) => this.expireOutboxUnder(host, fence))) groupProjectRegistry.touch();
    });
  }

  private async expireOutboxUnder(host: string, fence: () => void): Promise<boolean> {
    // A write whose pairing ended never expires or goes: it stays for the person to handle.
    const expired = (await this.outbox.load()).filter(i => i.host === host && i.attempt === undefined && writeActive(i) && Date.now() - Date.parse(i.queuedAt) > OUTBOX_EXPIRY_MS);
    for (const item of expired) { fence(); await this.outbox.recordRefusal(item, `It waited more than a day for ${this.link?.machineName(host) || 'its host'}.`, { assertCurrent: fence }); }
    fence();
    if (expired.length) await this.outbox.remove(new Set(expired.map(i => i.id)), fence);
    return expired.length > 0;
  }

  private async flushOutboxUnder(host: string, pairing: () => boolean, fence: () => void): Promise<void> {
    const blocked = new Set<string>();
    // A crash after a recorded answer but before removing its claim requires no POST.
    const answered = new Set((await this.outbox.settled.load()).map(op => op.id));
    // A change whose pairing ended is kept as it is, answered or not.
    const removable = (await this.outbox.load()).filter(item => item.host === host && answered.has(item.id) && writeActive(item));
    fence();
    if (removable.length) await this.outbox.remove(new Set(removable.map(item => item.id)), whileActive(removable, fence));
    for (;;) {
      await this.expireOutboxUnder(host, fence);
      const pending = await this.outbox.load();
      // Unknown operations cannot silently become a new automatic attempt in their lane.
      // Neither can a write whose pairing ended: the writes after it in its lane wait behind it, in order.
      for (const item of pending) if (item.host === host && (item.attempt !== undefined || !writeActive(item))) blocked.add(writeLane(item));
      const closed = new Set<string>();
      let previousLane: string | undefined;
      const run = pending.filter(i => {
        const lane = writeLane(i);
        if (previousLane !== undefined && previousLane !== lane) closed.add(previousLane);
        previousLane = lane;
        // Admit only a contiguous run of unclaimed writes; never reopen a lane
        // later in this batch. The receiver awaits each write and stops its lane on Ask.
        return i.host === host && i.attempt === undefined && !blocked.has(lane) && !closed.has(lane);
      }).slice(0, FLUSH_BATCH);
      const batch = run.slice(0, sentTogether(run));
      if (batch.length === 0 || !this.link?.connected(host)) break;
      fence();
      const { response } = await this.sendClaimed(host, batch, pairing);
      if (!response) break;
      // Answered under a pairing that has since ended: the writes may have been received, so they keep
      // their claim and stay unknown. Nothing is recorded from the answer and nothing is retried.
      fence();
      const answered = new Set<string>();
      const awaitingApproval = new Set<string>();
      for (const item of batch) {
        const result = response.results.find(r => r.id === item.id);
        if (!result) {
          // The ordered receiver skips later entries after Ask in this lane.
          // Only that explicit answer proves these entries were not attempted.
          if (awaitingApproval.has(writeLane(item))) { fence(); await this.outbox.clearAttempts([item], fence); }
          blocked.add(writeLane(item)); continue;
        }
        if (result.status === 'needs_approval') {
          fence(); await this.outbox.clearAttempts([item], fence); blocked.add(writeLane(item)); awaitingApproval.add(writeLane(item)); continue;
        }
        if (result.status === 'refused') {
          fence(); await this.outbox.recordRefusal(item, result.reason, { assertCurrent: fence });
          if ((await this.outbox.settled.load()).some(op => op.id === item.id)) answered.add(item.id);
        } else if (result.status === 'applied') {
          fence();
          if (item.write.op === 'post') noteLocalGroupRequestResult(item.id, item.groupProjectId, (result.result as BulletinMessage).id);
          if (await this.outbox.settle(item, { status: 'applied' }, fence)) answered.add(item.id);
          const unattributed = item.unattributed ?? [];
          fence();
          if (unattributed.length) await this.outbox.recordRefusal(item, `A saved change for ${unattributed.join(', ')} couldn't be applied: it wasn't clear which computer's agent it was for.`, { settle: false, assertCurrent: fence });
        }
      }
      fence();
      if (answered.size) await this.outbox.remove(answered, fence);
    }
  }

  /** Only an exact deterministic host record identifies a lost post. Absence and matching fields prove nothing. */
  /** `assertCurrent`: throws once the answer the board came from no longer holds; checked after every wait, before each write. */
  async reconcileUnknown(host: string, assertCurrent?: () => void): Promise<void> {
    for (const item of await this.outbox.load()) {
      if (item.host !== host || item.attempt?.version !== 1 || item.attempt.host !== host || !item.attempt.sourceMachine || item.write.op !== 'post') continue;
      // Sent under a pairing that has ended: a later pairing's board never settles it.
      if (!writeActive(item)) continue;
      const project = await this.inner.replicaFor(item.groupProjectId);
      if (project?.host?.machine !== host) continue;
      const id = forwardedMessageId(item.attempt.sourceMachine, item);
      const message = await getBulletinBoard(item.groupProjectId).getMessageById(id);
      if (!message || message.body !== item.write.body || message.topic !== normalizeChannelName(item.write.topic) || message.sender !== item.write.sender) continue;
      assertCurrent?.();
      if (await this.outbox.settle(item, { status: 'applied' }, assertCurrent)) await this.outbox.remove(new Set([item.id]), assertCurrent);
    }
  }

  /**
   * A membership write queued before per-member entries were keyed by address (#3516)
   * names this computer's agents by bare id, which the host would drop. Rekey the ones
   * known to be this computer's; what can't be attributed is left out and returned.
   */
  private async qualifiedForReplay(item: QueuedWrite): Promise<{ item: QueuedWrite; unattributed: string[] }> {
    const self = this.host.selfMachine();
    if (item.write.op !== 'membership') return { item, unattributed: [] };
    if (!self) throw new Error('Membership qualification needs this computer’s identity.');
    try {
      const replica = await this.inner.replicaFor(item.groupProjectId);
      if (!replica) throw new Error('Membership qualification needs its replica.');
      const [current, facts] = await Promise.all([readMembershipFile(item.groupProjectId, this.inner.hostMachineOf(replica)), this.inner.agentFacts()]);
      const { patch, unattributed } = qualifyQueuedPatch(item.write.patch, self, current, (id) => facts.has(id));
      return { item: { ...item, write: { op: 'membership', patch } }, unattributed };
    } catch (err) {
      // telemetry-exempt: leave the intent unsent until qualification can be preserved
      logFailure('core:group-project', 'Could not rekey a waiting membership write', err, { id: item.groupProjectId });
      throw err;
    }
  }
}
