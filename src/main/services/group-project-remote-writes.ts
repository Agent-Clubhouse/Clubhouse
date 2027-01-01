/**
 * Writes that other computers in the network send to a group project held here: each is checked against its author's
 * grants and switches, made at most once, and answered. `group-project-host.ts` makes the change itself.
 */
import { createHash } from 'crypto';
import { formatAgentAddress, parseAgentAddress } from '../../shared/agent-address';
import { canonical } from '../../shared/canonical';
import { errorText } from '../../shared/error-text';
import { canonicalMemberAddress, memberAddress } from '../../shared/group-project-members';
import {
  applyMembershipPatch,
  defaultMemberToolsOff,
  removesMemberTools,
  type MembershipPatch,
  type QueuedWrite,
  type WriteRequest,
  type WriteResponse,
  type WriteResult,
} from '../../shared/group-project-network';
import { knownGroupProjectTools } from '../../shared/group-project-permissions';
import type { GroupProject, GroupProjectMembership, GroupProjectTombstone } from '../../shared/group-project-types';
import { keyedSerialQueue } from '../util/serial-queue';
import { getAgentGrantRevision } from './agent-grants-store';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { callerGrants } from './clubhouse-mcp/grant-check';
import { groupMemberActive } from './group-project-bindings';
import { getBulletinBoard, normalizeChannelName } from './group-project-bulletin';
import type { groupProjectHost, GroupProjectNetworkLink } from './group-project-host';
import { GroupProjectHostError, outcomeUnknown } from './group-project-host-error';
import { linkedAgents } from './group-project-linked-agents';
import { groupProjectRegistry } from './group-project-registry';
import {
  assertGroupWriteCurrent,
  currentGroupWriteScope,
  withGroupWriteScope,
  type GroupWriteAuthority,
  type GroupWriteScope,
} from './group-project-write-authority';
import { APPLIED_TTL_MS, WRITE_FUTURE_SKEW_MS, WriteReceipts, type WriteProvenance } from './group-project-write-receipts';
import {
  forwardedMessageId,
  isPersonAuthor,
  ownDisabledTools,
  patchForMachine,
  REMOTE_ACTION,
  type RemoteWriteAction,
  sameJson,
  turnedOffMessage,
  writeLane,
  writeToolSwitch,
} from './group-project-write-rules';
import { capturePairing } from './pairing-bindings';

/** What a remote agent's write is checked against; answers a reason to refuse, or undefined to allow. */
export interface RemoteWriteCheck {
  approvalRequestId?: string;
  assertAuthorized?: () => void;
  project: GroupProject;
  machine: string;
  write: QueuedWrite;
  /** The author as a host-relative member address: `agentId@<sending machine>`. */
  address: string;
  isMember: boolean;
  action: RemoteWriteAction;
}
export type RemoteWritePending = { status: 'needs_approval'; requestId: string; expiresAt: string };
export type RemoteWriteGate = (check: RemoteWriteCheck) => Promise<string | RemoteWritePending | undefined> | string | RemoteWritePending | undefined;

/** What only the host knows. Functions, because each has to be read when it is used. */
interface HostInternals {
  /** In the group project's queue. */
  run<T>(groupProjectId: string, work: () => Promise<T>): Promise<T>;
  requireProject(groupProjectId: string): Promise<GroupProject>;
  seqOf(groupProjectId: string): Promise<number>;
  loadTombstones(): Promise<GroupProjectTombstone[]>;
  hostMachineOf(project: GroupProject): string | null;
  link(): GroupProjectNetworkLink | null;
  gate(): RemoteWriteGate | null;
  /** Goes up when whoever may write here can have changed: a write admitted before that is not made after it. */
  writeGeneration(): number;
}

export class RemoteGroupWrites {
  /** Writes from one sending computer, applied in order. */
  private senderQueue = keyedSerialQueue();
  private receipts = new WriteReceipts();

  constructor(private readonly host: typeof groupProjectHost, private readonly inner: HostInternals) {}

  /** Writes from another computer in the network, applied or refused here in order. */
  apply(machine: string, request: WriteRequest, authority?: GroupWriteAuthority): Promise<WriteResponse> {
    const sender = machine.toLowerCase();
    authority?.assertRequest();
    // Own-host writes use the local path. A network self-loop must never turn
    // a qualified policy subject into a bare host-relative membership subject.
    if (sender === this.host.selfMachine()) return Promise.resolve({ v: 1, results: request.writes.map(item => ({
      id: item.id, status: 'refused', reason: 'A network group write cannot originate from this host. Use the local write path.',
    })) });
    const writes = authority ? structuredClone(request.writes) : request.writes;
    const admissions = authority ? writes.map(item => {
      authority.assertRequest();
      const link = this.inner.link(), generation = this.inner.writeGeneration();
      const address = item.author.agentId ? formatAgentAddress({ agentId: parseAgentAddress(item.author.agentId).agentId, machine: sender }) : undefined;
      const policy = address ? canonical(callerGrants(address)) : undefined;
      const revision = address ? getAgentGrantRevision(address) : undefined;
      const identity = () => {
        authority.assertRequest();
        if (this.inner.link() !== link || this.inner.writeGeneration() !== generation) throw new Error('group_write_authority_retired');
      };
      const original = () => {
        identity();
        if (address && (canonical(callerGrants(address)) !== policy || getAgentGrantRevision(address) !== revision)) throw new Error('group_write_authority_retired');
      };
      return { key: authority.key, assertOperation: () => { authority.assertOperation(); original(); },
        assertRequest: original, assertDepartureIdentity: identity };
    }) : undefined;
    return this.senderQueue(sender, async () => {
      authority?.assertRequest();
      const results: WriteResult[] = [];
      const blocked = new Set<string>();
      for (const [index, item] of writes.entries()) {
        if (blocked.has(writeLane(item))) continue;
        const result = await this.applyRemoteWriteOnce(sender, item, admissions?.[index]);
        results.push(result);
        if (result.status === 'needs_approval') blocked.add(writeLane(item));
      }
      return { v: 1, results };
    });
  }

  /**
   * Each write is answered once: its answer is saved, and a write sent again
   * (its response was lost) gets the same answer. A post made before a crash
   * that lost its answer is found by its message id, made from the write's.
   */
  private async applyRemoteWriteOnce(machine: string, item: QueuedWrite, authority?: GroupWriteAuthority): Promise<WriteResult> {
    if (authority) return this.inner.run(item.groupProjectId, async () => {
      const refused = (reason: string): WriteResult => ({ id: item.id, status: 'refused', reason });
      authority.assertRequest();
      const now = Date.now(), age = now - Date.parse(item.queuedAt);
      if (Number.isFinite(age) && age < -WRITE_FUTURE_SKEW_MS) {
        // A clock rollback can make a previously admitted identity look future-dated.
        // Only an absent receipt proves that this refusal precedes its first claim.
        const known = !!await this.receipts.find(machine, item.id);
        authority.assertRequest();
        if (known || this.receipts.predates(machine, item.queuedAt)) throw outcomeUnknown('The sender clock is ahead and the original write may have been admitted. No effects were repeated.');
        return refused('The sender clock is more than 30 seconds ahead of this host. No write was admitted.');
      }
      if (!Number.isFinite(age) || age >= APPLIED_TTL_MS) throw outcomeUnknown('The original write is expired or unavailable; it was not resubmitted.');
      const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
      const payloadHash = hash(item);
      const address = item.author.agentId ? formatAgentAddress({ agentId: parseAgentAddress(item.author.agentId).agentId, machine }) : undefined;
      const policy = () => address ? hash(callerGrants(address)) : undefined;
      const policyRevision = () => address ? getAgentGrantRevision(address) : undefined;
      const earlier = await this.receipts.find(machine, item.id);
      authority.assertRequest();
      if (earlier && (!earlier.provenance || earlier.provenance.authorityKey !== authority.key || earlier.provenance.payloadHash !== payloadHash
        || earlier.provenance.policy !== policy() || earlier.provenance.policyRevision !== policyRevision())) {
        throw outcomeUnknown('The original write authority or operation changed; no operation was resubmitted.');
      }
      if (!earlier && this.receipts.predates(machine, item.queuedAt)) throw outcomeUnknown('This request predates the sender replay watermark; no operation was repeated.');
      const provenance: WriteProvenance = earlier?.provenance ? { ...earlier.provenance, phase: 'claimed' }
        : { version: 1, authorityKey: authority.key, payloadHash, phase: 'claimed', policy: policy(), policyRevision: policyRevision() };
      const link = this.inner.link(), generation = this.inner.writeGeneration();
      const pairingCurrent = capturePairing(machine);
      let membership: GroupProjectMembership | undefined;
      let memberAddress: string | undefined;
      const verifiedDepartures = new Set<string>();
      const memberWitness = (current: GroupProjectMembership, who: string) => hash({
        autoJoin: current.autoJoin, includeLinkedComputers: current.includeLinkedComputers, membershipPolicy: current.membershipPolicy,
        excluded: current.excluded.some(entry => entry.address === who),
        explicit: current.explicit.filter(entry => entry.address === who).map(entry => ({
          address: entry.address, kind: entry.kind, addedAt: entry.addedAt, autoProject: entry.autoProject, projectId: entry.projectId,
        })),
      });
      const scope: GroupWriteScope = { groupProjectId: item.groupProjectId, active: true, effects: new Set(),
        check: () => {
          authority.assertRequest();
          if (memberAddress && verifiedDepartures.has(memberAddress)) throw new Error('The original writer left this group project.');
          if (this.inner.link() !== link || this.inner.writeGeneration() !== generation || !this.inner.link()?.isMember(machine) || !pairingCurrent()
            || policy() !== provenance.policy || policyRevision() !== provenance.policyRevision
            || membership && memberAddress && memberWitness(membership, memberAddress) !== provenance.memberWitness) throw new Error('The original group write authority was retired.');
          if (scope.targetPrepared) {
            const project = groupProjectRegistry.getSync(item.groupProjectId);
            if (!project || this.host.isReplica(project) || project.scope?.reach !== 'network') throw new Error('The original group project is no longer available.');
          }
        },
        bindMembership: (current, who) => {
          membership = structuredClone(current); memberAddress = who;
          const witness = memberWitness(current, who);
          if (provenance.memberWitness !== undefined && provenance.memberWitness !== witness) throw new Error('The original group membership changed.');
          provenance.memberWitness = witness;
        },
        membershipChanged: current => { membership = structuredClone(current); },
        confirmDepartures: (addresses, current) => {
          (authority.assertDepartureIdentity ?? authority.assertRequest)();
          if (!membership || canonical(membership) !== canonical(current)) throw new Error('The saved departure changed.');
          for (const departed of addresses) verifiedDepartures.add(departed);
          if (memberAddress && verifiedDepartures.has(memberAddress)) provenance.memberWitness = memberWitness(current, memberAddress);
        },
        departureCheck: departed => {
          (authority.assertDepartureIdentity ?? authority.assertRequest)();
          const project = groupProjectRegistry.getSync(item.groupProjectId);
          if (!scope.active || !verifiedDepartures.has(departed) || !membership || !project || this.host.isReplica(project)
            || project.scope?.reach !== 'network' || this.inner.link() !== link || this.inner.writeGeneration() !== generation
            || !this.inner.link()?.isMember(machine)
            || membership.explicit.some(entry => entry.address === departed) && !membership.excluded.some(entry => entry.address === departed)) {
            throw new Error('The original verified departure is no longer current.');
          }
        },
      };
      if (earlier && earlier.provenance?.phase !== 'settled') throw outcomeUnknown();
      if (earlier && earlier.result.status !== 'needs_approval') return withGroupWriteScope(scope, async () => {
        const project = await this.inner.requireProject(item.groupProjectId);
        scope.targetPrepared = true;
        if (address) {
          const [members, current] = await Promise.all([this.host.resolveMembers(project.id), this.host.getMembership(project.id)]);
          if (current.excluded.some(entry => entry.address === address)
            || !members.some(member => member.address === address) && !current.explicit.some(entry => entry.address === address)) throw outcomeUnknown('The original group membership is unavailable; no operation was resubmitted.');
          scope.bindMembership?.(current, address);
        }
        scope.check();
        return earlier.result;
      });
      const persist = async (result: WriteResult, phase: WriteProvenance['phase']) => this.receipts.save({
        machine, id: item.id, result, queuedAt: item.queuedAt, at: new Date(now).toISOString(), provenance: { ...provenance, phase },
      }, phase === 'claimed' ? scope.check : undefined);
      // A durable pre-effect claim makes a lost/failed settlement non-replayable.
      // No callback or wire-supplied authority is stored in this private ledger.
      const unknown = refused('The write outcome is unknown. No effects will be repeated; inspect the original host before making a new request.');
      try { await persist(unknown, 'claimed'); }
      catch (error) {
        if (error instanceof GroupProjectHostError && error.code === 'queue_full') return refused(error.message);
        throw error;
      }
      return withGroupWriteScope(scope, async () => {
        let result: WriteResult, uncertain = false;
        try { result = await this.applyRemoteWrite(machine, item, earlier?.result.status === 'needs_approval' ? earlier.result.requestId : undefined, scope.check); }
        catch { /* telemetry-exempt: returned to the remote caller as a closed refusal */ result = refused(scope.effects.size ? 'The native write outcome is unknown; no effects will be repeated.' : 'The original authority retired before a native change; no operation was resubmitted.'); }
        if (result.status === 'applied') {
          try { await groupProjectRegistry.flush(); await getBulletinBoard(item.groupProjectId).flush(); }
          catch { /* telemetry-exempt: returned as an uncertain refusal; the receipt records it */ uncertain = true; result = refused('Native changes were admitted but their durable outcome is unknown. No effects will be repeated; inspect the original host.'); }
        }
        if (result.status === 'refused' && scope.effects.size) result = refused(`The write did not complete. Native changes may already be present (${[...scope.effects].join(', ')}). No effects will be repeated; inspect the original host. ${result.reason}`);
        // Receipt settlement remains allowed after revocation: it records what
        // already happened, and must not manufacture permission to run again.
        uncertain ||= result.status === 'refused' && scope.effects.size > 0;
        await persist(result, uncertain ? 'uncertain' : 'settled');
        if (uncertain && result.status === 'refused') throw outcomeUnknown(result.reason);
        return result;
      });
    });
    const earlier = await this.receipts.find(machine, item.id);
    if (earlier?.provenance && earlier.provenance.phase !== 'settled') throw outcomeUnknown();
    if (earlier && earlier.result.status !== 'needs_approval') return earlier.result;
    if (!earlier && this.receipts.predates(machine, item.queuedAt)) throw outcomeUnknown('This request predates the sender replay watermark.');

    const result = await this.applyRemoteWrite(machine, item, earlier?.result.status === 'needs_approval' ? earlier.result.requestId : undefined);
    if (result.status === 'applied') {
      // Durable before it's answered: a failed flush answers nothing, saves no receipt, and the
      // sender sends the write again with the same id.
      await groupProjectRegistry.flush();
      await getBulletinBoard(item.groupProjectId).flush();
    }
    await this.receipts.save({ machine, id: item.id, queuedAt: item.queuedAt, result, at: new Date().toISOString() });

    return result;
  }

  /**
   * A change from another computer takes effect on this computer's live bindings
   * at once, for the tools it turns off. It turns nothing on.
   */
  private turnOffHere(project: GroupProject, membership: GroupProjectMembership): void {
    for (const binding of bindingManager.getAllBindings()) {
      if (binding.targetKind !== 'group-project' || binding.targetId !== project.id) continue;
      const off = knownGroupProjectTools(ownDisabledTools(membership, this.host.addressOf(project, binding.agentId), this.inner.hostMachineOf(project)));
      const live = binding.disabledTools ?? [];
      const stricter = [...new Set([...live, ...off])];
      if (stricter.length > live.length) bindingManager.setDisabledTools(binding.agentId, project.id, stricter);
    }
  }

  /**
   * Who may make a remote write (#3363, fails closed). An agent on the sending
   * computer must be a member; anything beyond posting is the grants' to allow
   * (#3360 registers the gate), and without a gate only posting is. The person
   * may (their computers already control each other). A computer's own
   * housekeeping (channels, its agents' inboxes, its agents' membership
   * entries, its agents' join and leave notes) covers only its own agents.
   */
  private async authorizeRemote(project: GroupProject, machine: string, item: QueuedWrite, approvalRequestId?: string): Promise<string | RemoteWritePending | undefined> {
    const { author, write } = item;
    if (author.agentId !== undefined) {
      const parsed = parseAgentAddress(author.agentId);
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(parsed.agentId)) return 'Invalid agent author.';
      if (parsed.machine && parsed.machine !== machine) return 'An agent author must belong to the authenticated computer.';
      const address = memberAddress(parsed.agentId, machine, this.inner.hostMachineOf(project));
      const [members, membership] = await Promise.all([this.host.resolveMembers(project.id), this.host.getMembership(project.id)]);
      const isMember = !membership.excluded.some((entry) => entry.address === address) && groupMemberActive(project.id, address)
        && (members.some((m) => m.address === address) || membership.explicit.some((e) => e.address === address));
      currentGroupWriteScope(project.id)?.bindMembership?.(membership, address);
      assertGroupWriteCurrent(project.id);
      // Before the grant gate, which may ask the person here about it.
      const tool = writeToolSwitch(write);
      if (tool === undefined) return 'This computer can’t check that kind of change.';
      if (tool && ownDisabledTools(membership, address, this.inner.hostMachineOf(project)).includes(tool)) return turnedOffMessage(tool);
      const action = REMOTE_ACTION[write.op];
      const gate = this.inner.gate();
      if (gate) return gate({ project, machine, write: item, address, isMember, action, approvalRequestId, assertAuthorized: () => {
        assertGroupWriteCurrent(project.id);
        if (!this.inner.link()?.isMember(machine)) throw new Error('The sending computer is no longer a network member.');
      } });
      if (!isMember) return 'Only a member of this group project can do that.';
      if (action !== 'group_project.post') return 'This change needs a lead or admin grant on its host.';
      return undefined;
    }
    if (isPersonAuthor(author)) return undefined;
    switch (write.op) {
      case 'ensureChannels':
      case 'ensureInbox':
      case 'membership':
        return undefined;
      case 'post':
        if (write.sender === 'system' && normalizeChannelName(write.topic) === 'system') return undefined;
        return 'A post from another computer needs an author.';
      default:
        return 'A change from another computer needs an author.';
    }
  }

  /** What a connection has off is only its own computer's to say, for one of its members. */
  private async assertHeldIsTheSenders(project: GroupProject, machine: string, current: GroupProjectMembership, patch: MembershipPatch): Promise<void> {
    const sent = Object.entries(patch.memberTools ?? {}).filter(([, change]) => change.held);
    if (sent.length === 0) return;
    const hostMachine = this.inner.hostMachineOf(project);
    const members = new Set([...await this.host.resolveMembers(project.id), ...current.explicit, ...patch.addExplicit].map((entry) => entry.address));
    for (const [address] of sent) {
      const member = canonicalMemberAddress(address, hostMachine);
      if (parseAgentAddress(member).machine !== machine || !members.has(member) || current.excluded.some((entry) => entry.address === member)) {
        throw new GroupProjectHostError('refused', 'What is off for a member can only come from its own computer, while it is a member.');
      }
    }
  }

  private async applyRemoteWrite(machine: string, item: QueuedWrite, approvalRequestId?: string, check?: () => void): Promise<WriteResult> {
    const refuse = (reason: string): WriteResult => ({ id: item.id, status: 'refused', reason });
    const id = item.groupProjectId;
    check?.();
    if ((await this.inner.loadTombstones()).some((t) => t.groupProjectId === id)) return refuse('This group project was deleted.');
    const project = await groupProjectRegistry.get(id);
    if (!project) return refuse('This group project no longer exists.');
    if (this.host.isReplica(project)) return refuse('This computer is not its host.');
    if (project.scope?.reach !== 'network') return refuse('This group project is no longer shared with your network.');
    const scope = currentGroupWriteScope(id);
    if (scope) scope.targetPrepared = true;
    check?.();
    const denied = await this.authorizeRemote(project, machine, item, approvalRequestId).catch((err: unknown) => `Not allowed: ${errorText(err)}`);
    if (typeof denied === 'object') return { id: item.id, ...denied };
    if (typeof denied === 'string' && denied) return refuse(denied);
    const write = item.write;
    const system = !item.author.agentId && !isPersonAuthor(item.author);
    try {
      let result: unknown;
      switch (write.op) {
        case 'post': {
          const topic = normalizeChannelName(write.topic);
          if (topic === 'system' && !(system && write.sender === 'system')) return refuse('The system channel is reserved.');
          const messageId = forwardedMessageId(machine, item);
          result = await this.host.post(id, write.sender, write.topic, write.body, { messageId, remoteOrigin: true, urgent: write.urgent, author: { ...item.author, ...(item.author.agentId && { agentId: this.host.memberAddress(project, parseAgentAddress(item.author.agentId).agentId, machine) }) } });
          break;
        }
        case 'deleteMessage':
          result = await this.host.deleteMessage(id, write.topic, write.messageId);
          break;
        case 'deleteTopic':
          if (normalizeChannelName(write.topic) === 'system') return refuse('The system channel can\'t be deleted.');
          result = await this.host.deleteTopic(id, write.topic);
          break;
        case 'setTopicProtected':
          await this.host.setTopicProtected(id, write.topic, write.isProtected);
          break;
        case 'update':
          await this.host.update(id, write.fields);
          // Says the per-tool default changes were applied, not dropped.
          if (write.fields.defaultTools) result = { defaultTools: 1 };
          break;
        case 'membership': {
          if ((!system && ['autoJoin', 'includeLinkedComputers', 'membershipPolicy'].some((key) => key in write.patch.set))
            || write.patch.addExplicit.some((entry) => entry.autoProject !== undefined)) return refuse('Only the computer that holds this group project can change automatic membership.');
          const { membership: saved } = await this.host.updateMembership(id, async (draft) => {
            const patch = system ? patchForMachine(write.patch, machine, draft) : structuredClone(write.patch);
            if (draft.membershipPolicy === 'project-3546' && project.scope?.level === 'project') {
              const linked = await linkedAgents(project.scope, this.host.selfMachine(), (fp) => this.host.isNetworkMember(fp));
              for (const entry of patch.addExplicit) {
                if (draft.explicit.some((old) => old.address === entry.address)) continue;
                const agent = linked.available.find((candidate) => candidate.agentId === entry.address && candidate.kind === entry.kind);
                if (!agent) throw new GroupProjectHostError('out_of_scope', 'Remote agents must belong to an explicitly linked project copy with a verified inventory.');
                entry.projectId = agent.projectId;
                entry.projectName = agent.projectName;
                entry.name = agent.name;
                if (draft.autoJoin && draft.includeLinkedComputers && agent.kind === 'durable') {
                  entry.autoProject = { machine: agent.machine, projectId: agent.projectId! };
                }
              }
            }
            await this.assertHeldIsTheSenders(project, machine, draft, patch);
            const defaults = defaultMemberToolsOff(project.metadata);
            const next = applyMembershipPatch(draft, patch, defaults);
            // An older computer sends every member's list, made from what it last saw: taken only if nothing comes back on.
            if (patch.set.disabledTools !== undefined && removesMemberTools(draft, next, defaults)) {
              const name = this.inner.link()?.machineName(machine) || 'that computer';
              throw new GroupProjectHostError('refused', `This would turn tools back on that are off on this group project. Update Clubhouse on ${name}, or if it’s up to date, change the switch there again.`);
            }
            // A subscription comes with no agent as its author, so it is checked by whose it is.
            const hostMachine = this.inner.hostMachineOf(project);
            for (const address of new Set([...Object.keys(draft.subscriptions ?? {}), ...Object.keys(next.subscriptions ?? {})])) {
              const member = canonicalMemberAddress(address, hostMachine);
              if (parseAgentAddress(member).machine === machine && !sameJson(draft.subscriptions?.[address], next.subscriptions?.[address])
                && ownDisabledTools(draft, member, hostMachine).includes('subscribe_topic')) {
                throw new GroupProjectHostError('refused', turnedOffMessage('subscribe_topic'));
              }
            }
            return next;
          });
          this.turnOffHere(project, saved);
          // Says the per-member changes were applied, not dropped.
          if (write.patch.memberTools) result = { memberTools: 1, heldTools: 1 };
          break;
        }
        case 'ensureChannels':
          await this.host.ensureChannels(id);
          break;
        case 'ensureInbox': {
          // A computer speaks for its own agents only.
          const address = canonicalMemberAddress(write.address, this.inner.hostMachineOf(project));
          if (parseAgentAddress(address).machine !== machine) return refuse('An inbox can only be claimed for an agent on the computer asking.');
          result = await this.host.ensureInbox(id, write.agentName, address);
          break;
        }
      }
      return { id: item.id, status: 'applied', seq: await this.inner.seqOf(id), ...(result !== undefined && { result }) };
    } catch (err) {
      // telemetry-exempt: answered to the sending computer, which shows it to the author
      return refuse(errorText(err));
    }
  }
}
