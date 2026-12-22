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
  BulletinMessage, GroupProject, GroupProjectChange, GroupProjectChangePart, GroupProjectCreateOptions, GroupProjectDeliveryHold, GroupProjectDeliveryMembers, GroupProjectHost,
  DigestSince, GroupOperationSection, GroupProjectMemberView, GroupProjectMembership, GroupProjectNetworkRefusal, GroupProjectNetworkState,
  GroupProjectOperation, GroupProjectOperations, GroupWriteOutcome,
  GroupProjectScope, GroupProjectScopeOptions, GroupProjectTombstone, TopicDigest,
} from '../../shared/group-project-types';
import { GROUP_KEPT_OFF_HERE_MESSAGE, GROUP_SAVED_ON_HOST_MESSAGE, GROUP_WRITE_UNKNOWN_MESSAGE } from '../../shared/group-project-types';
import { isValidBoardIncarnation, isValidPostId } from '../../shared/group-project-identity';
import {
  GroupProjectScopeError, memberInScope, membersLeavingScope, resolveGroupProjectScope, sameGroupProjectScope,
} from '../../shared/group-project-scope';
import { canonicalMemberAddress, memberAddress } from '../../shared/group-project-members';
import {
  GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION, getDefaultGroupProjectDisabledToolsFromMetadata, knownGroupProjectTools,
} from '../../shared/group-project-permissions';
import { noteLocalGroupPost, noteLocalGroupRequest, noteLocalGroupRequestResult } from './group-project-local-origin';
import { parseAgentAddress } from '../../shared/agent-address';
import { groupProjectRegistry } from './group-project-registry';
import {
  PROJECT_CHANNELS, destroyBulletinBoard, ensureInboxChannel, ensureProjectChannels, flushAllBulletinBoards,
  getBulletinBoard, normalizeChannelName, resolveInboxChannel, retireGroupCreationBoard,
} from './group-project-bulletin';
import { emptyMembership, readMembershipFile, validateMembership, writeMembershipFile, membershipRevisionWitness } from './group-project-membership-file';
import * as fs from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import {
  assertGroupProjectId, groupProjectDir, hostStatePath, networkAcceptedPath, networkAppliedPath, networkKeptToolsPath, networkOperationsPath, networkOutboxPath, networkRefusalsPath, replicaStatePath,
  replicaTombstonesPath, tombstonesPath,
} from './group-project-paths';
import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  applyMemberToolChange, applyMembershipPatch, changesDefaultTools, defaultMemberToolsOff, isEmptyPatch, membershipPatch, perToolDefaults, qualifyQueuedPatch,
  removesDefaultTools, removesMemberTools, savedDefaultToolsOff, shownReason,
  type GroupProjectUpdateFields, type MemberSwitchChange, type MembershipPatch, type QueuedWrite, type ReplicaSnapshot, type SyncRequest, type SyncResponse, type WriteAuthor, type WriteOp, type WriteRequest, type WriteResponse, type WriteResult,
} from '../../shared/group-project-network';
import { readJsonFile, StaleAnswerError, whileCurrent, writeJsonFile } from './group-project-json-file';
import * as annexIdentity from './annex-identity';
import { networkEnabled } from './annex-settings';
import type { SettingsCommitPrecondition } from './settings-store';
import * as annexPeers from './annex-peers';
import * as projectStore from './project-store';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { annexEphemeralSession } from './annex-network-profile';
import { appLog } from './log-service';
import { publishAppEvent } from './app-event-bus';
import { linkedAgents, projectsExplicitlyLinked } from './group-project-linked-agents';
import { canonical } from '../../shared/canonical';
import { formatAgentAddress } from '../../shared/agent-address';
import { callerGrants } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision } from './agent-grants-store';
import { ControlRequestError } from './annex-control';
import { deferGroupCreationNotification, assertGroupWriteCurrent, beforeGroupWriteEffect, currentGroupWriteScope, groupWritePrecondition, withGroupWriteScope, withoutGroupWriteScope, type GroupWriteAuthority, type GroupWriteScope } from './group-project-write-authority';
import { projectLinksStore } from './project-links-store';
import { markBoardChanged } from './group-change-signal';
import type { GroupScopeMemberOutcome } from '../../shared/remote-group-scope-apply';
import type { ScopeRecordTransition } from './group-project-registry';
import type { McpBinding } from './clubhouse-mcp/types';
import { bindGroupCopy, bindMembershipChange, groupMemberActive, keepInactiveMembers, personInLocalWindow, switchOffMembersOf } from './group-project-bindings';
import { bindCreatedRecords, capturePairing, recordActive, remotePeers } from './pairing-bindings';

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

export type GroupProjectHostErrorCode =
  | 'not_found' | 'changed' | 'invalid' | 'network_unavailable' | 'out_of_scope'
  /** #3363: only the host can do this; a copy whose host left; the host refused; too much waiting. */
  | 'not_host' | 'read_only' | 'refused' | 'queue_full' | 'outcome_unknown';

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

export class GroupProjectHostError extends Error {
  /** For a change sent from a copy: its id in the change list. */
  operationId?: string;
  constructor(readonly code: GroupProjectHostErrorCode, message: string) {
    super(message);
    this.name = 'GroupProjectHostError';
  }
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

type ChangeListener = (change: GroupProjectChange) => void;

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

/** The grant a remote agent's write needs (#3360's actions). */
export type RemoteWriteAction = 'group_project.post' | 'group_project.lead' | 'group_project.admin';

const REMOTE_ACTION: Record<WriteOp['op'], RemoteWriteAction> = {
  post: 'group_project.post',
  ensureChannels: 'group_project.post',
  ensureInbox: 'group_project.post',
  deleteMessage: 'group_project.lead',
  deleteTopic: 'group_project.lead',
  setTopicProtected: 'group_project.lead',
  update: 'group_project.admin',
  membership: 'group_project.admin',
};

/**
 * The member tool switch a write comes under: null when no switch does, so only
 * grants apply, and undefined for a kind of write not listed here, which is
 * refused. A description or instructions change is `set_project_info`, whichever
 * tool made it: the host can't tell them apart.
 */
function writeToolSwitch(write: WriteOp): string | null | undefined {
  switch (write.op) {
    case 'post': return 'post_bulletin';
    case 'deleteMessage': return 'delete_messages';
    case 'deleteTopic': return 'clear_topic';
    case 'update': return write.fields.description !== undefined || write.fields.instructions !== undefined ? 'set_project_info' : null;
    // Subscriptions are checked where the membership change is applied.
    case 'membership':
    case 'setTopicProtected':
    case 'ensureChannels':
    case 'ensureInbox': return null;
    default: return undefined;
  }
}

/** What the record turns off for a member itself, under any spelling of its address. Defaults are not part of it. */
function ownToolList(membership: GroupProjectMembership, address: string, hostMachine: string | null): string[] | undefined {
  const lists = Object.entries(membership.disabledTools ?? {}).filter(([key]) => canonicalMemberAddress(key, hostMachine) === address);
  return lists.length > 0 ? lists.flatMap(([, tools]) => tools) : undefined;
}
function ownDisabledTools(membership: GroupProjectMembership, address: string, hostMachine: string | null): string[] {
  return ownToolList(membership, address, hostMachine) ?? [];
}

const turnedOffMessage = (tool: string): string => `${tool} is turned off for this member on this group project.`;

const DEFAULTS_BACK_ON = 'This would turn default tools back on that are off on this group project. Change those switches from an up to date Clubhouse.';

/** The record fields to save on the host: per-tool default changes merged into the defaults it has. */
function mergedDefaults(metadata: Record<string, unknown> | undefined, fields: GroupProjectUpdateFields): Omit<GroupProjectUpdateFields, 'defaultTools'> {
  const { defaultTools, ...rest } = fields;
  if (!defaultTools) {
    // A whole list names nothing it turns on, so it is taken only if it turns nothing on.
    if (changesDefaultTools(rest) && removesDefaultTools(metadata, rest)) throw new GroupProjectHostError('refused', DEFAULTS_BACK_ON);
    return rest;
  }
  const tools = knownGroupProjectTools(applyMemberToolChange(savedDefaultToolsOff(metadata), defaultTools));
  return { ...rest, metadata: { ...rest.metadata, defaultDisabledTools: tools, defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION } };
}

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

/** The person, on any of their computers: an author with no agent, labelled as the user. */
const isPersonAuthor = (author: WriteAuthor): boolean => author.agentId === undefined && author.label === 'user';

/** Membership fields kept per member address; a computer may set only its own agents' entries. */
const PER_ADDRESS_FIELDS = new Set(['subscriptions', 'disabledTools']);

/** A computer's own housekeeping changes only its own agents' membership entries. */
function patchForMachine(patch: MembershipPatch, machine: string, current: GroupProjectMembership): MembershipPatch {
  const own = (address: string) => parseAgentAddress(address).machine === machine;
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch.set)) {
    if (!PER_ADDRESS_FIELDS.has(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const merged: Record<string, unknown> = { ...((current[key] as Record<string, unknown> | undefined) ?? {}) };
    for (const address of Object.keys(merged)) if (own(address)) delete merged[address];
    for (const [address, entry] of Object.entries(value as Record<string, unknown>)) if (own(address)) merged[address] = entry;
    set[key] = merged;
  }
  return {
    addExplicit: patch.addExplicit.filter((e) => own(e.address)),
    removeExplicit: patch.removeExplicit.filter(own),
    addExcluded: patch.addExcluded.filter((e) => own(e.address)),
    removeExcluded: patch.removeExcluded.filter(own),
    set,
    ...(patch.memberTools && { memberTools: Object.fromEntries(Object.entries(patch.memberTools).filter(([address]) => own(address))) }),
  };
}

/** Tools kept off on this copy for one member, because its host didn't take the change. */
interface KeptTools { groupProjectId: string; address: string; tools: string[] }
const HOST_SUPPORT_TTL_MS = 60_000;

/** What a write does to members' switches: nothing, per-member changes, or an older whole map. */
function switchChanges(write: WriteOp): Array<[string, MemberSwitchChange | { list: string[] }]> {
  if (write.op !== 'membership') return [];
  const whole = write.patch.set.disabledTools as Record<string, unknown> | null | undefined;
  return [
    ...Object.entries(write.patch.memberTools ?? {}),
    ...Object.entries(whole ?? {}).flatMap(([address, list]): Array<[string, { list: string[] }]> => (Array.isArray(list) ? [[address, { list: list.filter((tool): tool is string => typeof tool === 'string') }]] : [])),
  ];
}
/** What a change leaves off: what it turns off, and what the member already had off there. */
const turnedOff = (change: MemberSwitchChange | { list: string[] }): string[] => ('list' in change ? change.list : [...change.off, ...change.held ?? []]);
const changesSwitches = (write: WriteOp): boolean => write.op === 'membership' && (write.patch.memberTools !== undefined || write.patch.set.disabledTools !== undefined);
/** A refusal's reason, saying what stays off here when the change turned tools off. */
const refusalReason = (write: WriteOp, reason: string): string => (
  !reason.includes(GROUP_KEPT_OFF_HERE_MESSAGE) && switchChanges(write).some(([, change]) => ('list' in change ? change.list : change.off).length > 0) ? `${reason} ${GROUP_KEPT_OFF_HERE_MESSAGE}` : reason);

/** Private durable pre-POST claim. Presence, even after interrupted settlement, forbids automatic resend. */
interface OutboxAttempt { version: 1; batchId: string; since: string; sourceMachine: string; host: string; payloadHash: string }
type OutboxItem = QueuedWrite & { host: string; attempt?: OutboxAttempt; membershipQualified?: true; unattributed?: string[] };
const UNKNOWN_WRITE = GROUP_WRITE_UNKNOWN_MESSAGE;
const outcomeUnknown = (reason = UNKNOWN_WRITE) => new GroupProjectHostError('outcome_unknown', reason);
interface StoredList<T> { version: 1; items: T[] }
interface ReplicaState { version: 1; syncedAt?: string; hostRemoved?: boolean }
/** A member's tools off by a change the host applied at `seq`. */
interface AcceptedTools { groupProjectId: string; address: string; tools: string[]; seq: number }
/** A copy this computer dropped: deleted on its host, or no longer shared as of `seq`. */
interface ReplicaTombstone { groupProjectId: string; host: string; seq: number; at: string; kind: 'deleted' | 'unshared'; viewsPurged?: boolean }
/** What a host answered a remote write, kept so a replayed write gets the same answer. */
interface WriteProvenance {
  version: 1; authorityKey: string; payloadHash: string; phase: 'claimed' | 'settled' | 'uncertain';
  policy?: string; policyRevision?: string; memberWitness?: string;
}
interface AppliedWrite { machine: string; id: string; result: WriteResult; at: string; queuedAt?: string; provenance?: WriteProvenance }
interface AppliedStore extends StoredList<AppliedWrite> { watermarks?: Record<string, number> }
/** An in-flight or uncertain receipt is never an eviction candidate. */
function protectedReceipt(record: AppliedWrite, now: number): boolean {
  if (record.provenance && record.provenance.phase !== 'settled') return true;
  if (record.result?.status === 'needs_approval') return !Number.isFinite(Date.parse(record.result.expiresAt)) || Date.parse(record.result.expiresAt) > now;
  return record.result?.status !== 'applied' && record.result?.status !== 'refused';
}
function receiptQueueTime(record: AppliedWrite): number {
  const queued = Date.parse(record.queuedAt ?? '');
  // Older private records lack queuedAt. Admission allowed at most 30s future skew.
  return Number.isFinite(queued) ? queued : Date.parse(record.at) + WRITE_FUTURE_SKEW_MS;
}

const APPLIED_MAX = 2000;
const APPLIED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WRITE_FUTURE_SKEW_MS = 30_000;
// Admission uses sender queuedAt; receipts use host admission time. Retain beyond
// the latest accepted future timestamp's entire request window before pruning.
const APPLIED_RETENTION_MS = APPLIED_TTL_MS + 2 * WRITE_FUTURE_SKEW_MS;

const OUTBOX_MAX_PER_PROJECT = 200;
const OUTBOX_MAX_TOTAL = 1000;
const OUTBOX_EXPIRY_MS = 24 * 60 * 60 * 1000;
const FLUSH_BATCH = 20;
const REFUSALS_MAX = 200;
/** Answered changes kept for status (#3550): this many, no older than this. */
const OPERATIONS_SETTLED_MAX = 200;
const OPERATIONS_SETTLED_TTL_MS = 60 * 60 * 1000;
/** The most waiting changes one status read lists; the rest are counted. */
const OPERATIONS_QUEUED_READ_MAX = 50;
const OPERATIONS_SETTLED_READ_MAX = 20;

/** Where a change's status shows. Housekeeping (channels, inboxes) has no place on the page. */
const OPERATION_SECTION: Partial<Record<WriteOp['op'], GroupOperationSection>> = {
  post: 'posts',
  update: 'details',
  membership: 'members',
  deleteMessage: 'cleanup',
  deleteTopic: 'cleanup',
  setTopicProtected: 'cleanup',
};

/** A kept answer. Malformed entries read as nothing: an unknown status is never an applied one. */
function validSettled(value: unknown): GroupProjectOperation | null {
  const v = value as Partial<GroupProjectOperation> | null;
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || typeof v.groupProjectId !== 'string' || typeof v.op !== 'string'
    || typeof v.since !== 'string' || typeof v.settledAt !== 'string' || !Number.isFinite(Date.parse(v.settledAt))
    || !v.section || !['members', 'details', 'cleanup', 'posts'].includes(v.section)
    || !v.author || typeof v.author !== 'object' || typeof v.author.label !== 'string') return null;
  const outcome = v.outcome as Partial<GroupWriteOutcome> | undefined;
  if (outcome?.status === 'applied') return v as GroupProjectOperation;
  if (outcome?.status === 'unknown' && typeof outcome.reason === 'string' && typeof outcome.since === 'string') return v as GroupProjectOperation;
  if (outcome?.status === 'refused' && typeof outcome.reason === 'string') return { ...v, outcome: { ...outcome, reason: shownReason(outcome.reason) } } as GroupProjectOperation;
  return null;
}

function validateStoredList<T>(value: unknown): StoredList<T> {
  const v = value as Partial<StoredList<T>> | null;
  if (!v || typeof v !== 'object' || v.version !== 1 || !Array.isArray(v.items)) throw new Error('Group project network state is not a valid version 1 record.');
  return { version: 1, items: v.items };
}

/** Rows of members' turned-off tools. One wrong row makes the file unreadable, so a copy holds its tools off. */
function memberToolRows<T extends KeptTools>(value: unknown, valid: (row: T) => boolean = () => true): StoredList<T> {
  const list = validateStoredList<T>(value);
  if (!list.items.every((row) => row && typeof row.groupProjectId === 'string' && typeof row.address === 'string'
    && Array.isArray(row.tools) && row.tools.every((tool) => typeof tool === 'string') && valid(row))) {
    throw new Error('Saved tool switches are unreadable.');
  }
  return list;
}

function validateReplicaState(value: unknown): ReplicaState {
  const v = value as Partial<ReplicaState> | null;
  if (!v || typeof v !== 'object' || v.version !== 1) throw new Error('Group project copy state is not a valid version 1 record.');
  return { version: 1, ...(typeof v.syncedAt === 'string' && { syncedAt: v.syncedAt }), ...(v.hostRemoved === true && { hostRemoved: true }) };
}

// Explicit wire fields: private send provenance must never leave this store.
const stripHost = (item: OutboxItem): QueuedWrite => ({ id: item.id, groupProjectId: item.groupProjectId, queuedAt: item.queuedAt, author: item.author, write: item.write });
/** An unanswered caller holds only its own writes in this group, never the entire host. */
const writeLane = (item: QueuedWrite): string => JSON.stringify([item.groupProjectId, item.author.agentId ?? `person:${item.author.label}`]);

/**
 * How many of these go in one request: a change that sends a tool as off waits
 * for the answer to an earlier one that turns it on.
 */
function sentTogether(items: readonly QueuedWrite[]): number {
  const turningOn = new Set<string>();
  const key = (item: QueuedWrite, address: string, tool: string) => `${item.groupProjectId}\n${address}\n${tool}`;
  for (const [index, item] of items.entries()) {
    const changes = switchChanges(item.write);
    for (const [address, change] of changes) {
      if (!('list' in change) && change.held?.some((tool) => turningOn.has(key(item, address, tool)))) return index;
    }
    for (const [address, change] of changes) {
      if (!('list' in change)) for (const tool of change.on) turningOn.add(key(item, address, tool));
    }
  }
  return items.length;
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

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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
  private queues = new Map<string, Promise<unknown>>();
  private hostStates = new Map<string, HostState>();
  private rollbackHolds = new Map<string, GroupProjectDeliveryHold>();
  private replicaIntegrityHolds = new Map<string, GroupProjectDeliveryHold>();
  private hostNotices = new Map<string, string>();
  private admissionBatches = new Map<string, { accepting: boolean; pending: Map<string, { name: string; address: string }>; promise: Promise<void> }>();
  private tombstones: GroupProjectTombstone[] | null = null;
  private reconciled: Promise<void> | null = null;
  private listeners = new Set<ChangeListener>();
  private memberResolver: GroupProjectMemberResolver | null = null;
  private deliveryMemberResolver: GroupProjectDeliveryMemberResolver | null = null;
  private deliveryHoldProvider: DeliveryHoldProvider | null = null;
  private membershipInventoryListeners = new Set<(groupProjectId: string) => void>();
  private link: GroupProjectNetworkLink | null = null;
  private remoteWriteGate: RemoteWriteGate | null = null;
  private outbox: OutboxItem[] | null = null;
  private outboxReadRequired = false;
  private refusals: GroupProjectNetworkRefusal[] | null = null;
  private kept: KeptTools[] | null = null;
  private memberSupport = new Map<string, { at: number; supported: boolean }>();
  private defaultSupport = new Map<string, { at: number; supported: boolean }>();
  /** Forwarding and flushing to one host, in order (#3363). */
  private hostChains = new Map<string, Promise<unknown>>();
  /** Catch-up from one host, one at a time, whoever asks. */
  private syncChains = new Map<string, Promise<unknown>>();
  /** Every read-modify-write of the outbox, refusals and remote-write outcomes. */
  private fileChains = new Map<string, Promise<unknown>>();
  /** Writes from one sending computer, applied in order. */
  private senderChains = new Map<string, Promise<unknown>>();
  private replicaTombstones: ReplicaTombstone[] | null = null;
  private appliedWrites: AppliedWrite[] | null = null;
  private appliedWatermarks: Record<string, number> = {};
  private writeGeneration = 0;
  /** Changes made here that their hosts applied or refused, lately (#3550). Waiting ones are the outbox. */
  private settled: GroupProjectOperation[] | null = null;
  private accepted: AcceptedTools[] | null = null;
  private operationListeners = new Set<(groupProjectId: string) => void>();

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

  private run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (exclusiveScope.getStore()?.has(id)) {
      // Queuing behind the exclusive() that is running this call would wait forever.
      const error = new GroupProjectHostError('invalid', `A host write to ${id} inside exclusive() must pass { withinExclusive: true }.`);
      appLog('core:group-project', 'warn', error.message, { meta: { id, stack: error.stack } });
      return Promise.reject(error);
    }
    const previous = this.queues.get(id) ?? Promise.resolve();
    const step = (): Promise<T> => fn();
    const next: Promise<T> = previous.then(step, step);
    const settle = (): void => undefined;
    const tail: Promise<void> = next.then(settle, settle);
    this.queues.set(id, tail);
    void tail.then(() => { if (this.queues.get(id) === tail) this.queues.delete(id); });
    return next;
  }

  /** Run `fn` after everything queued under `key` in `chains` has settled. */
  private serial<T>(chains: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
    const previous = chains.get(key) ?? Promise.resolve();
    const step = (): Promise<T> => fn();
    const next: Promise<T> = previous.then(step, step);
    const settle = (): void => undefined;
    const tail: Promise<void> = next.then(settle, settle);
    chains.set(key, tail);
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return next;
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
    const precondition = groupWritePrecondition(id, 'sequence');
    if (precondition) await writeJsonFile(hostStatePath(id), nextState, { precondition });
    else await writeJsonFile(hostStatePath(id), nextState);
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
    this.membershipInventoryListeners.add(listener);
    return () => { this.membershipInventoryListeners.delete(listener); };
  }

  /** Called by group-project-membership when local membership inventory changes. */
  notifyMembershipInventoryChanged(groupProjectId: string): void {
    for (const listener of [...this.membershipInventoryListeners]) {
      try {
        listener(groupProjectId);
      } catch {
        // telemetry-exempt: listener failures do not affect membership reconciliation
      }
    }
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
    if (!this.isReplica(project)) {
      try {
        const state = exclusiveScope.getStore()?.has(id) || currentGroupWriteScope(id)
          ? await this.ensureHostIncarnationLocked(id)
          : await this.run(id, () => this.ensureHostIncarnationLocked(id));
        return state.boardIncarnation
          ? { boardIncarnation: state.boardIncarnation, hold: null }
          : { boardIncarnation: null, hold: { code: 'missing_incarnation', reason: 'Automatic delivery is held because this group project has no persisted board identity.', since: new Date().toISOString() } };
      } catch (err) {
        // telemetry-exempt: fail closed for automatic delivery; logged for diagnosis
        appLog('core:group-project', 'error', 'Could not read or migrate group project host state; holding automatic delivery', {
          meta: { groupProjectId: id, error: err instanceof Error ? err.message : String(err) },
        });
        return { boardIncarnation: null, hold: { code: 'unreadable_host_state', reason: 'Automatic delivery is held because this group project’s host state could not be read or saved.', since: new Date().toISOString() } };
      }
    }
    try {
      const state = await this.readHostState(id);
      const hold = this.replicaStateHold(id, state);
      if (hold) return { boardIncarnation: null, hold };
      return { boardIncarnation: state.boardIncarnation!, hold: null };
    } catch (err) {
      // telemetry-exempt: fail closed for automatic delivery; logged for diagnosis
      appLog('core:group-project', 'error', 'Could not read replica host state; holding automatic delivery', {
        meta: { groupProjectId: id, error: err instanceof Error ? err.message : String(err) },
      });
      return { boardIncarnation: null, hold: { code: 'unreadable_host_state', reason: 'Automatic delivery is held because this copy’s host state could not be read.', since: new Date().toISOString() } };
    }
  }

  /** Current verified board incarnation for this group project, or null when held/missing. */
  async boardIncarnationOf(id: string): Promise<string | null> {
    return (await this.deliveryIdentity(id)).boardIncarnation;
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
      return { code: 'missing_incarnation', reason: 'Automatic delivery is held until the host sends a verified board identity. Delivery will resume automatically once synced.', since: new Date().toISOString() };
    }
    return null;
  }

  private async deliveryHoldForView(project: GroupProject): Promise<GroupProjectDeliveryHold | null> {
    const runtimeHold = this.deliveryHoldProvider?.(project.id);
    if (runtimeHold) return runtimeHold;
    const integrity = this.replicaIntegrityHolds.get(project.id);
    if (integrity) return integrity;
    const rollback = this.rollbackHolds.get(project.id);
    if (rollback) return rollback;
    try {
      const state = await this.readHostState(project.id);
      if (state.incarnationMismatch) return this.replicaStateHold(project.id, state);
      return this.isReplica(project) ? this.replicaStateHold(project.id, state) : null;
    } catch {
      // telemetry-exempt: corrupt host.json surfaces a visible hold on the view
      return { code: 'unreadable_host_state', reason: 'Automatic delivery is held because this group project’s host state could not be read.', since: new Date().toISOString() };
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
    for (const listener of this.listeners) {
      try {
        withoutGroupWriteScope(() => listener(change));
      } catch {
        // telemetry-exempt: a listener's failure isn't the writer's; listeners report their own
      }
    }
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
    const body = async () => {
      const project = await this.requireProject(id);
      let seq: number | undefined;
      const reserve = async (options?: { rotateIncarnation?: boolean }) => {
        if (seq === undefined) seq = await this.reserveSeq(id, options);
        return seq;
      };
      const result = await apply({ project, reserve });
      if (seq !== undefined) this.emit({ groupProjectId: id, seq, part, ...(departed.length && { departed }) });
      return result;
    };
    return inQueue || currentGroupWriteScope(id) ? body() : this.run(id, body);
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
    const precondition = groupWritePrecondition(next.groupProjectId, 'delete-tombstone');
    if (precondition) await writeJsonFile(tombstonesPath(), tombstones, { precondition });
    else await writeJsonFile(tombstonesPath(), tombstones);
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
        appLog('core:group-project', 'warn', 'Failed to seed project channels', {
          meta: { projectId: created.id, error: err instanceof Error ? err.message : String(err) },
        });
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
      const writeOutcome = await this.forward<GroupWriteOutcome>(replica, { op: 'update', fields }, this.replicaAuthor(options.author),
        () => ({ status: 'applied' }),
        item => ({ status: 'queued', waitingFor: this.hostNameOf(replica), since: item.queuedAt }));
      // Reconnect may settle this write during readback; preserve the outcome returned by its own forward.
      const current = await this.get(id);
      return current && { ...current, writeOutcome };
    }
    try {
      return await this.commit(id, 'record', async ({ project, reserve }) => {
        // Worked out here, against the defaults as they are now.
        const saving = mergedDefaults(project.metadata, defaultToolsOn ? perToolDefaults(project.metadata, fields, defaultToolsOn) : fields);
        const unchanged = (['name', 'description', 'instructions'] as const).every((key) => saving[key] === undefined || saving[key] === project[key])
          && (saving.metadata === undefined || sameJson({ ...project.metadata, ...saving.metadata }, project.metadata));
        if (unchanged) return { ...await this.view(project), writeOutcome: { status: 'applied' as const } };
        await reserve();
        const updated = await groupProjectRegistry.update(id, saving);
        return updated && { ...await this.view(updated), writeOutcome: { status: 'applied' as const } };
      }, options.withinExclusive);
    } catch (err) {
      // telemetry-exempt: update of an absent group project answers null, as before; anything else rethrows
      if (err instanceof GroupProjectHostError && err.code === 'not_found') return null;
      throw err;
    }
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
    const body = async () => {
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
    };
    return options.withinExclusive ? body() : this.run(id, body);
  }

  /**
   * Finish a begun delete, once its cascade is done: mark the tombstone
   * `deleted`, then remove the record and the board, membership and sequence
   * state. Safe to repeat. A failed removal rejects, and the next start retries
   * it from the `deleted` tombstone.
   */
  finishDelete(id: string, options: { withinExclusive?: boolean } = {}): Promise<GroupProjectTombstone> {
    assertGroupProjectId(id);
    const body = async () => {
      const tombstone = await this.tombstoneOf(id);
      if (!tombstone) throw new GroupProjectHostError('not_found', `Group project ${id} has no delete in progress.`);
      const done: GroupProjectTombstone = { ...tombstone, state: 'deleted' };
      if (tombstone.state !== 'deleted') await this.saveTombstone(done);
      if (await groupProjectRegistry.hasRecord(id)) {
        await groupProjectRegistry.delete(id);
        await groupProjectRegistry.flush();
      }
      this.hostStates.delete(id);
      this.rollbackHolds.delete(id);
      this.replicaIntegrityHolds.delete(id);
      this.hostNotices.delete(id);
      await destroyBulletinBoard(id, { strict: true });
      return { ...done, host: { ...done.host } };
    };
    return options.withinExclusive ? body() : this.run(id, body);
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
    const body = async () => {
      await this.reconcile();
      const existing = await groupProjectRegistry.get(id);
      if (!existing) return { deleted: false };
      if (this.isReplica(existing)) throw this.notHost(existing, 'delete');
      await this.beginDelete(id, { expectedSeq: options.expectedSeq, withinExclusive: true });
      return { deleted: true, tombstone: await this.finishDelete(id, { withinExclusive: true }) };
    };
    return options.withinExclusive ? body() : this.run(id, body);
  }

  // ── Membership ───────────────────────────────────────────────────────────

  async getMembership(id: string): Promise<GroupProjectMembership> {
    const project = await this.requireProject(id);
    return readMembershipFile(id, this.hostMachineOf(project));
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
      const memberTools = this.memberToolChanges(replica, current, next, options.switchesFor, options.turnOn);
      if (memberTools) patch.memberTools = memberTools;
      const connection = options.connectionOff;
      const change = connection && memberTools?.[connection.address];
      // With a list of its own, a binding made again takes that list, so there is nothing to add to it.
      if (connection && change && !ownToolList(current, connection.address, hostMachine)) {
        const held = await this.heldTools(id, connection.address, connection.tools, change.on);
        if (held.length > 0) change.held = held;
      }
      if (['autoJoin', 'includeLinkedComputers', 'membershipPolicy'].some((key) => key in patch.set)) {
        throw new GroupProjectHostError('not_host', 'Only the computer that holds this group project can change automatic membership.');
      }
      const seq = await this.seqOf(id);
      if (isEmptyPatch(patch)) return { membership: current, seq, unchanged: true };
      if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
      beforeGroupWriteEffect(id, 'replica-forward');
      const result = await this.forward(replica, { op: 'membership', patch }, options.author ?? { label: 'membership' },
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
        appLog('core:group-project', 'warn', 'Could not read agents for group project scope', {
          meta: { projectId: project.id, error: err instanceof Error ? err.message : String(err) },
        });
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
      return this.forward<BulletinMessage>(replica, { op: 'post', sender, topic, body, ...(options.urgent && { urgent: true }) }, options.author ?? { label: sender }, (result) => result as BulletinMessage, (item) => ({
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
    if (replica) return this.forward(replica, { op: 'deleteMessage', topic, messageId }, this.replicaAuthor(options.author), Boolean, () => true);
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
    if (replica) return this.forward(replica, { op: 'deleteTopic', topic }, this.replicaAuthor(options.author), Boolean, () => true);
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
    if (replica) return this.forward(replica, { op: 'setTopicProtected', topic, isProtected }, this.replicaAuthor(options.author), (): undefined => undefined, (): undefined => undefined);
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
      return this.forward(replica, { op: 'ensureChannels' }, { label: 'system' }, (): undefined => undefined, (): undefined => undefined);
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

  /** Single joins share the same admission transaction as automatic batches. */
  async ensureMemberAdmission(id: string, name: string, address: string): Promise<void> {
    return this.ensureMemberAdmissions(id, [{ name, address }]);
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
    const alreadyAdmitted = async (name: string, address: string): Promise<boolean> => {
      const channel = await resolveInboxChannel(id, name, address);
      return (await board.inboxOwner(channel)) === address && await board.hasTopic(channel) && board.isTopicProtected(channel);
    };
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

  /** Seed a member's inbox, kept apart from any other member with the same name (#1646). Returns its channel. */
  async ensureInbox(id: string, agentName: string, address: string, options: { withinExclusive?: boolean } = {}): Promise<string> {
    const replica = await this.replicaFor(id);
    if (replica) {
      const canonical = this.addressOf(replica, address);
      const board = getBulletinBoard(id);
      const channel = await resolveInboxChannel(id, agentName, canonical);
      if ((await board.inboxOwner(channel)) === canonical && (await board.hasTopic(channel)) && board.isTopicProtected(channel)) return channel;
      return this.forward(replica, { op: 'ensureInbox', agentName, address: canonical }, { label: agentName }, (result) => (typeof result === 'string' ? result : channel), () => channel);
    }
    return this.commit(id, 'board', async ({ project, reserve }) => {
      const canonical = this.addressOf(project, address);
      const board = getBulletinBoard(id);
      const channel = await resolveInboxChannel(id, agentName, canonical);
      if ((await board.inboxOwner(channel)) === canonical && (await board.hasTopic(channel)) && board.isTopicProtected(channel)) return channel;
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

  private async loadOutbox(): Promise<OutboxItem[]> {
    if (!this.outbox) {
      this.outbox = (await readJsonFile(networkOutboxPath(), (): StoredList<OutboxItem> => {
        if (this.outboxReadRequired) throw outcomeUnknown();
        return { version: 1, items: [] };
      }, validateStoredList<OutboxItem>)).items;
      this.outboxReadRequired = false;
    }
    return this.outbox;
  }

  private async saveOutbox(items: OutboxItem[], current?: () => void): Promise<void> {
    const precondition = current ? { prepare: async () => { current(); }, check: current } : undefined;
    await writeJsonFile(networkOutboxPath(), { version: 1, items } satisfies StoredList<OutboxItem>, precondition ? { precondition } : {});
    this.outbox = items;
  }

  /** Change the outbox under one lock, so two writes at once both stay queued. `unchanged`: nothing is saved. */
  private editOutbox<T>(fn: (items: OutboxItem[]) => { items: OutboxItem[]; result: T; unchanged?: boolean }, current?: () => void): Promise<T> {
    return this.serial(this.fileChains, 'outbox', async () => {
      current?.();
      const { items, result, unchanged } = fn([...(await this.loadOutbox())]);
      current?.();
      if (unchanged) return result;
      try {
        await this.saveOutbox(items, current);
      } catch (error) {
        // The replacement may have committed before its await failed. Invalidate
        // under the edit lock; no later flush/edit may trust the old unsent cache.
        this.outboxReadRequired ||= (this.outbox?.length ?? 0) > 0;
        this.outbox = null;
        throw error;
      }
      return result;
    });
  }

  private async removeFromOutbox(ids: ReadonlySet<string>, current?: () => void): Promise<void> {
    const groups = await this.editOutbox((items) => ({
      items: items.filter((i) => !ids.has(i.id)),
      result: new Set(items.filter((i) => ids.has(i.id)).map((i) => i.groupProjectId)),
    }), current);
    for (const group of groups) this.emitOperations(group);
  }

  private async loadRefusals(): Promise<GroupProjectNetworkRefusal[]> {
    if (!this.refusals) {
      this.refusals = (await readJsonFile(networkRefusalsPath(), (): StoredList<GroupProjectNetworkRefusal> => ({ version: 1, items: [] }), validateStoredList<GroupProjectNetworkRefusal>)).items
        // Saved by an earlier version, a reason may not be bounded.
        .map((refusal) => (typeof refusal.reason === 'string' ? { ...refusal, reason: shownReason(refusal.reason) } : refusal));
    }
    return this.refusals;
  }

  /**
   * Keep a refusal for the directory, once per write id (a replay after a crash finds it), and settle the
   * write's status as refused unless the write was applied and only part of it wasn't.
   */
  /** `assertCurrent`: throws once the answer this refusal comes from no longer holds; checked after every wait, before each write. */
  private async recordRefusal(item: OutboxItem, rawReason: string, options: { settle?: boolean; assertCurrent?: () => void } = {}): Promise<void> {
    const { assertCurrent } = options;
    // Only when the refusal is the change's outcome: a note about part of an applied change says nothing was kept.
    const reason = options.settle !== false ? refusalReason(item.write, rawReason) : rawReason;
    const refusal: GroupProjectNetworkRefusal = {
      id: item.id, groupProjectId: item.groupProjectId, op: item.write.op, reason, at: new Date().toISOString(), author: item.author,
    };
    if (options.settle !== false) await this.settle(item, { status: 'refused', reason }, assertCurrent);
    assertCurrent?.();
    const fresh = await this.serial(this.fileChains, 'refusals', async () => {
      const current = await this.loadRefusals();
      assertCurrent?.();
      if (current.some((r) => r.id === item.id)) return false;
      const items = [...current, refusal].slice(-REFUSALS_MAX);
      const precondition = assertCurrent ? { prepare: async () => { assertCurrent(); }, check: assertCurrent } : undefined;
      await writeJsonFile(networkRefusalsPath(), { version: 1, items } satisfies StoredList<GroupProjectNetworkRefusal>, precondition ? { precondition } : {});
      this.refusals = items;
      return true;
    });
    if (!fresh) return;
    try {
      this.link?.notifyRefusal?.(refusal);
    } catch {
      // telemetry-exempt: the refusal is kept for the directory whatever the notice does
    }
  }

  /** The person has seen a group project's refusals. */
  async dismissRefusals(id: string): Promise<void> {
    await this.serial(this.fileChains, 'refusals', async () => {
      const items = (await this.loadRefusals()).filter((r) => r.groupProjectId !== id);
      assertGroupWriteCurrent(id);
      const precondition = groupWritePrecondition(id, 'refusals');
      if (precondition) await writeJsonFile(networkRefusalsPath(), { version: 1, items } satisfies StoredList<GroupProjectNetworkRefusal>, { precondition });
      else await writeJsonFile(networkRefusalsPath(), { version: 1, items } satisfies StoredList<GroupProjectNetworkRefusal>);
      this.refusals = items;
    });
    // Runs after the refusals commit: clearing matching refused settled entries is best-effort
    // cleanup on a separate file chain (the statuses age out on their own) and must not abort or
    // claim rollback of the already-committed refusals dismissal.
    await this.serial(this.fileChains, 'operations', async () => {
      const current = await this.loadSettled();
      const items = current.filter((op) => !(op.groupProjectId === id && op.outcome.status === 'refused'));
      if (items.length === current.length) return;
      await this.saveSettled(items);
      this.settled = items;
    }).catch((err: unknown) => {
      // telemetry-exempt: the statuses age out on their own
      appLog('core:group-project', 'warn', 'Could not clear change statuses', { meta: { id, error: err instanceof Error ? err.message : String(err) } });
    });
    groupProjectRegistry.touch();
    this.emitOperations(id);
  }

  private async replicaState(id: string): Promise<ReplicaState> {
    return readJsonFile(replicaStatePath(id), (): ReplicaState => ({ version: 1 }), validateReplicaState);
  }

  private async networkView(project: GroupProject): Promise<GroupProjectNetworkState | undefined> {
    if (project.scope?.reach !== 'network') return undefined;
    const refusals = (await this.loadRefusals()).filter((r) => r.groupProjectId === project.id);
    const waitingWrites = (await this.loadOutbox()).filter((i) => i.groupProjectId === project.id && i.attempt === undefined).length;
    if (!this.isReplica(project)) return { role: 'host', state: 'online', waitingWrites, refusals };
    const replica = await this.replicaState(project.id).catch((): ReplicaState => ({ version: 1 }));
    const host = project.host!.machine!;
    const state = replica.hostRemoved || (this.link && !this.link.isMember(host)) ? 'host-removed'
      : this.link?.connected(host) ? 'online' : 'cached';
    return { role: 'replica', state, waitingWrites, ...(replica.syncedAt && { syncedAt: replica.syncedAt }), refusals };
  }

  /**
   * A write on a copy goes to its host: at once when the host is connected and
   * nothing waits before it, otherwise into the queue for when it's back. One
   * decision at a time per host, so writes reach it in the order they were made.
   */
  /** Only a caller that explicitly represents the person may author a person write. */
  private replicaAuthor(author?: WriteAuthor): WriteAuthor {
    if (!author || (!author.agentId && author.label !== 'user')) {
      throw new GroupProjectHostError('invalid', 'A replica change needs an explicit agent or person author.');
    }
    if (author.agentId !== undefined) {
      const parsed = parseAgentAddress(author.agentId);
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(parsed.agentId) || (parsed.machine && parsed.machine !== this.selfMachine())) {
        throw new GroupProjectHostError('invalid', 'An agent author must belong to this computer.');
      }
    }
    return author;
  }

  private async forward<T>(project: GroupProject, write: WriteOp, author: WriteAuthor, applied: (result: unknown) => T, queued: (item: OutboxItem) => T): Promise<T> {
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
    const replica = await this.replicaFor(id);
    if (!replica) return { waiting: [], unconfirmed: [] };
    const hostMachine = this.hostMachineOf(replica);
    const items = (await this.loadOutbox()).filter((item) => item.groupProjectId === id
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
      const expected = `msg_${Date.parse(item.queuedAt) || 0}_${createHash('sha256').update(`${this.selfMachine()}\u0000${item.id}`).digest('hex').slice(0, 12)}`;
      noteLocalGroupRequest(item.id, expected);
    }
    const replica = await this.replicaState(project.id).catch((): ReplicaState => ({ version: 1 }));
    if (replica.hostRemoved || (this.link && !this.link.isMember(host))) {
      const reason = `${this.hostNameOf(project)} left your network. This group project is read-only here.`;
      admission.admitted = await this.settle(item, { status: 'refused', reason });
      throw new GroupProjectHostError('read_only', reason);
    }
    let outcome: { result?: WriteResult };
    // Sent only under the pairing with its host now; see sendClaimed.
    const pairing = capturePairing(host);
    const fence = () => { if (!pairing()) throw new StaleAnswerError(); };
    // Once the outcome is recorded, a tidy-up the ended pairing stops is left for a later flush.
    const unlessStale = (err: unknown): void => { if (!(err instanceof StaleAnswerError)) throw err; };
    try {
      outcome = await this.serial(this.hostChains, host, async (): Promise<{ result?: WriteResult }> => {
        // An explicit new person edit is a new intent, not a retry of an unknown operation. A change
        // whose pairing ended holds its lane for every later change in it, a person's included: never overtaken.
        const waiting = (await this.loadOutbox()).some((i) => i.host === host && writeLane(i) === writeLane(item)
          && (!this.writeActive(i) || !(i.attempt !== undefined && !item.author.agentId && item.author.label === 'user')));
        try { await this.enqueue(project, item, pairing); } catch (err) {
          // The pairing the change was made under ended before it was saved: not queued, not sent.
          if (err instanceof StaleAnswerError) {
            await this.keepSwitches(item, false);
            throw new GroupProjectHostError('refused', refusalReason(item.write, `Not sent: the pairing with ${this.hostNameOf(project)} changed before this change was saved.`));
          }
          // A save that failed may still have been written.
          admission.admitted = await this.loadOutbox().then((items) => items.some((i) => i.id === item.id), () => true);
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
          if (result.status === 'needs_approval') await this.clearAttempts([item], fence);
          return { result };
        }
        return {};
      });
    } catch (err) {
      if (err instanceof StaleAnswerError) throw outcomeUnknown();
      // telemetry-exempt: a full queue is the answer, shown to the author as a refusal
      if (err instanceof GroupProjectHostError && err.code === 'queue_full') admission.admitted = await this.settle(item, { status: 'refused', reason: err.message });
      throw err;
    }
    // From here the answer is recorded only while that pairing holds; once it ends the write keeps its claim, unknown.
    if (outcome.result && !pairing()) throw outcomeUnknown();
    if (outcome.result?.status === 'applied') {
      if (write.op === 'post') noteLocalGroupRequestResult(item.id, project.id, (outcome.result.result as BulletinMessage).id);
      let unrecorded = false;
      try {
        if (await this.settle(item, { status: 'applied' }, fence)) await this.removeFromOutbox(new Set([item.id]), fence).catch(unlessStale);
        else if (!pairing()) throw outcomeUnknown();
        if (item.unattributed?.length) await this.recordRefusal(item, `A saved change for ${item.unattributed.join(', ')} couldn't be applied: it wasn't clear which computer's agent it was for.`, { settle: false, assertCurrent: fence }).catch(unlessStale);
      } catch (err) {
        // telemetry-exempt: logged, and thrown below as saved on the host
        if (err instanceof GroupProjectHostError && err.code === 'outcome_unknown') throw err;
        appLog('core:group-project', 'warn', 'The host applied a change this copy could not record', { meta: { id: project.id, error: err instanceof Error ? err.message : String(err) } });
        unrecorded = true;
      }
      await this.syncFrom(host).catch((err: unknown) => {
        // telemetry-exempt: the copy catches up on the host's next notice
        appLog('core:group-project', 'warn', 'Could not catch up after a write', { meta: { id: project.id, error: err instanceof Error ? err.message : String(err) } });
      });
      // The host has it, so this is never "not saved" (#5096).
      if (unrecorded) throw outcomeUnknown(GROUP_SAVED_ON_HOST_MESSAGE);
      return applied(outcome.result.result);
    }
    if (outcome.result?.status === 'refused') {
      const reason = refusalReason(item.write, outcome.result.reason);
      if (await this.settle(item, { status: 'refused', reason }, fence)) await this.removeFromOutbox(new Set([item.id]), fence).catch(unlessStale);
      else if (!pairing()) throw outcomeUnknown();
      const verb = changesSwitches(item.write) ? 'didn’t take' : 'refused';
      throw new GroupProjectHostError('refused', `${this.hostNameOf(project)} ${verb} this change: ${reason}`);
    }
    groupProjectRegistry.touch();
    this.emitOperations(project.id);
    if (this.settled?.some(operation => operation.id === item.id && operation.outcome.status === 'unknown')) throw outcomeUnknown();
    return queued(item);
  }

  // ── Change status (#3550) ──

  private async loadSettled(): Promise<GroupProjectOperation[]> {
    if (!this.settled) {
      try {
        const stored = await readJsonFile(networkOperationsPath(), (): StoredList<unknown> => ({ version: 1, items: [] }), validateStoredList<unknown>);
        this.settled = stored.items.map(validSettled).filter((op): op is GroupProjectOperation => op !== null);
      } catch (err) {
        // telemetry-exempt: a status file that can't be read leaves statuses unknown; nothing is shown as applied
        appLog('core:group-project', 'warn', 'Could not read change statuses', { meta: { error: err instanceof Error ? err.message : String(err) } });
        this.settled = [];
      }
    }
    return this.settled;
  }

  private saveSettled(items: GroupProjectOperation[], current?: () => void): Promise<void> {
    const precondition = current ? { prepare: async () => { current(); }, check: current } : undefined;
    return writeJsonFile(networkOperationsPath(), { version: 1, items } satisfies StoredList<GroupProjectOperation>, precondition ? { precondition } : {});
  }

  /**
   * Record a change's answer under its own write id, once: a replay of a write
   * the host already answered finds the first answer and changes nothing.
   * Writes with no place on the page (housekeeping) are not recorded.
   */
  private async settle(item: OutboxItem, outcome: Exclude<GroupWriteOutcome, { status: 'queued' }>, assertCurrent?: () => void): Promise<boolean> {
    // Even housekeeping needs a durable outcome before a possible-send claim is released.
    const section = OPERATION_SECTION[item.write.op] ?? 'details';
    try {
      // Saved before the outcome: once answered, the waiting change no longer holds its turn-offs.
      assertCurrent?.();
      await this.keepSwitches(item, outcome.status === 'applied', assertCurrent);
      await this.serial(this.fileChains, 'operations', async () => {
        assertCurrent?.();
        const now = Date.now();
        const current = await this.loadSettled();
        assertCurrent?.();
        const existing = current.find(op => op.id === item.id);
        if (existing && !(existing.outcome.status === 'unknown' && outcome.status !== 'unknown')) return;
        const operation: GroupProjectOperation = {
          id: item.id, groupProjectId: item.groupProjectId, op: item.write.op, section, author: item.author,
          since: item.queuedAt, settledAt: new Date(now).toISOString(), outcome,
        };
        const items = [...current.filter((op) => op.id !== item.id && now - Date.parse(op.settledAt!) < OPERATIONS_SETTLED_TTL_MS), operation].slice(-OPERATIONS_SETTLED_MAX);
        await this.saveSettled(items, assertCurrent);
        this.settled = items;
      });
    } catch (err) {
      // telemetry-exempt: the status is a convenience; the change itself is already decided
      appLog('core:group-project', 'warn', 'Could not record a change status', { meta: { id: item.groupProjectId, error: err instanceof Error ? err.message : String(err) } });
      return false;
    }
    this.emitOperations(item.groupProjectId);
    return true;
  }

  /**
   * A group project's changes made here: those waiting for its host (the
   * outbox), and those answered in the last hour. Bounded, newest last.
   */
  async operations(id: string): Promise<GroupProjectOperations> {
    assertGroupProjectId(id);
    const project = await groupProjectRegistry.get(id);
    const waitingFor = project && this.isReplica(project) ? this.hostNameOf(project) : 'its host';
    const answered = new Set((await this.loadSettled()).map((op) => op.id));
    const outbox = (await this.loadOutbox()).filter((i) => i.groupProjectId === id && !answered.has(i.id));
    // What a waiting change waits for: a change whose pairing with its host ended is never sent under a
    // new one, and the later changes in its lane wait behind it, in order.
    const held = new Set<string>();
    const waitsFor = new Map<string, string>();
    for (const i of outbox) {
      const lane = writeLane(i);
      if (held.has(lane)) waitsFor.set(i.id, `an earlier change for ${waitingFor}`);
      else if (!this.writeActive(i)) { held.add(lane); waitsFor.set(i.id, `a person's decision (its pairing with ${waitingFor} ended)`); }
    }
    const queued = outbox
      .filter((i) => OPERATION_SECTION[i.write.op] || i.attempt !== undefined)
      .map((i): GroupProjectOperation => ({
        id: i.id, groupProjectId: id, op: i.write.op, section: OPERATION_SECTION[i.write.op] ?? 'details', author: i.author, since: i.queuedAt,
        outcome: i.attempt !== undefined ? { status: 'unknown', since: i.queuedAt, reason: UNKNOWN_WRITE } : { status: 'queued', waitingFor: waitsFor.get(i.id) ?? waitingFor, since: i.queuedAt },
      }));
    const now = Date.now();
    const settled = (await this.loadSettled())
      .filter((op) => op.groupProjectId === id && (OPERATION_SECTION[op.op as WriteOp['op']] || op.outcome.status === 'unknown') && now - Date.parse(op.settledAt!) < OPERATIONS_SETTLED_TTL_MS)
      .slice(-OPERATIONS_SETTLED_READ_MAX);
    const keptOff = project && this.isReplica(project) ? await this.keptOffHere(project) : [];
    return {
      operations: [...queued.slice(-OPERATIONS_QUEUED_READ_MAX), ...settled], omittedQueued: Math.max(0, queued.length - OPERATIONS_QUEUED_READ_MAX),
      ...(keptOff.length > 0 && { keptOff }),
    };
  }

  /** The tools off on this copy only: kept off here, and not off in the host's record. */
  private async keptOffHere(project: GroupProject): Promise<NonNullable<GroupProjectOperations['keptOff']>> {
    const kept = (await this.loadKept()).filter((entry) => entry.groupProjectId === project.id);
    if (kept.length === 0) return [];
    const recorded = (await this.getMembership(project.id)).disabledTools ?? {};
    return kept.flatMap((entry) => {
      const agentId = this.localAgentId(project, entry.address);
      const tools = entry.tools.filter((tool) => !recorded[entry.address]?.includes(tool));
      return agentId && tools.length > 0 ? [{ agentId, tools, host: this.hostNameOf(project) }] : [];
    });
  }

  private async loadAccepted(): Promise<AcceptedTools[]> {
    // A missing file reads as empty by design: it is first written when a host applies a switch
    // change, so before that there is nothing to hold. A file that is there but wrong throws.
    this.accepted ??= (await readJsonFile(networkAcceptedPath(), (): StoredList<AcceptedTools> => ({ version: 1, items: [] }),
      (value) => memberToolRows<AcceptedTools>(value, (row) => Number.isSafeInteger(row.seq)))).items;
    return this.accepted;
  }

  /**
   * Keep what an applied switch change turned off until the copy here has
   * caught up with it: until then its record is the one from before. Saved
   * before the change leaves the outbox.
   */
  private async keepAccepted(batch: OutboxItem[], results: readonly WriteResult[]): Promise<void> {
    for (const result of results) {
      const item = batch.find((entry) => entry.id === result.id);
      if (result.status !== 'applied' || !item) continue;
      const changes = switchChanges(item.write);
      if (changes.length === 0) continue;
      await this.serial(this.fileChains, 'accepted', async () => {
        const id = item.groupProjectId;
        const synced = await this.seqOf(id);
        let items = await this.loadAccepted();
        for (const [address, change] of changes) {
          const same = (e: AcceptedTools) => e.groupProjectId === id && e.address === address;
          const earlier = items.find(same);
          // The latest answer for a member stands.
          if (earlier && earlier.seq > result.seq) continue;
          const tools = 'list' in change ? change.list : applyMemberToolChange(earlier && earlier.seq > synced ? earlier.tools : [], change);
          items = [...items.filter((e) => !same(e)), ...(tools.length > 0 ? [{ groupProjectId: id, address, tools, seq: result.seq }] : [])];
        }
        await writeJsonFile(networkAcceptedPath(), { version: 1, items } satisfies StoredList<AcceptedTools>);
        this.accepted = items;
      });
    }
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
          if (!held || held.length === later.held!.length || entry.attempt !== undefined || entry.membershipQualified || !this.writeActive(entry)) continue;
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
    if (!dropped(await this.loadOutbox())) return;
    await this.editOutbox((items) => {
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
    const answered = new Set((await this.loadSettled()).filter((op) => op.outcome.status !== 'unknown').map((op) => op.id));
    const off = new Set<string>();
    for (const item of await this.loadOutbox()) {
      if (item.groupProjectId !== id || answered.has(item.id)) continue;
      for (const [member, change] of switchChanges(item.write)) if (member === address) for (const tool of turnedOff(change)) off.add(tool);
    }
    const synced = await this.seqOf(id);
    for (const entry of await this.loadAccepted()) {
      if (entry.groupProjectId === id && entry.address === address && entry.seq > synced) for (const tool of entry.tools) off.add(tool);
    }
    for (const entry of await this.loadKept()) if (entry.groupProjectId === id && entry.address === address) for (const tool of entry.tools) off.add(tool);
    return [...off];
  }

  /** What default changes still waiting for the host turn off on this copy; undefined when none wait. */
  async waitingDefaultToolsOff(id: string): Promise<string[] | undefined> {
    assertGroupProjectId(id);
    const answered = new Set((await this.loadSettled()).filter((op) => op.outcome.status !== 'unknown').map((op) => op.id));
    const changes = (await this.loadOutbox()).flatMap((item) => (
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
  private async heldTools(id: string, address: string, connection: readonly string[], on: readonly string[]): Promise<string[]> {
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
  private memberToolChanges(
    project: GroupProject, current: GroupProjectMembership, next: GroupProjectMembership,
    switchesFor: string | undefined, turnOn: readonly string[] = [],
  ): Record<string, MemberSwitchChange> | undefined {
    const hostMachine = this.hostMachineOf(project);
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

  private async loadKept(): Promise<KeptTools[]> {
    this.kept ??= (await readJsonFile(networkKeptToolsPath(), (): StoredList<KeptTools> => ({ version: 1, items: [] }),
      (value) => memberToolRows<KeptTools>(value))).items;
    return this.kept;
  }

  /** A change's outcome here: what it turned off stays off unless the host took it; what the host took is its to say. */
  private async keepSwitches(item: OutboxItem, taken: boolean, assertCurrent?: () => void): Promise<void> {
    const changes = switchChanges(item.write);
    if (changes.length === 0) return;
    await this.serial(this.fileChains, 'kept-tools', async () => {
      const byMember = new Map((await this.loadKept()).map((entry) => [`${entry.groupProjectId}\n${entry.address}`, entry]));
      for (const [address, change] of changes) {
        const key = `${item.groupProjectId}\n${address}`;
        const had = byMember.get(key)?.tools ?? [];
        // An older whole list the host took says everything about that member.
        const decided = 'list' in change ? new Set([...had, ...change.list]) : new Set([...turnedOff(change), ...change.on]);
        const tools = taken ? had.filter((tool) => !decided.has(tool)) : [...new Set([...had, ...turnedOff(change)])];
        if (tools.length > 0) byMember.set(key, { groupProjectId: item.groupProjectId, address, tools });
        else byMember.delete(key);
      }
      // Never trimmed: a row that goes turns its tools back on here.
      const items = [...byMember.values()];
      if (sameJson(items, await this.loadKept())) return;
      // Turning back on needs the answer to still hold; keeping off doesn't.
      if (taken) assertCurrent?.();
      await writeJsonFile(networkKeptToolsPath(), { version: 1, items } satisfies StoredList<KeptTools>);
      this.kept = items;
    });
  }

  /** What this computer last learned each host takes. Asked again after a reconnect. */
  forgetHostSupport(machine: string): void {
    this.memberSupport.delete(machine.toLowerCase());
    this.defaultSupport.delete(machine.toLowerCase());
  }

  /** For a copy: whether its host applies per-member tool changes; null when this isn't a copy or it can't be asked now. */
  async hostTakesMemberTools(id: string): Promise<boolean | null> {
    const host = (await this.replicaFor(id))?.host?.machine;
    return host && this.link?.connected(host) ? this.takesMemberTools(host) : null;
  }

  /** Whether the host at `machine` merges per-tool default changes; null when it couldn't be asked. */
  private async takesDefaultTools(machine: string): Promise<boolean | null> {
    const known = this.defaultSupport.get(machine);
    if (known && Date.now() - known.at < HOST_SUPPORT_TTL_MS) return known.supported;
    const supported = this.link?.defaultToolsSupport ? await this.link.defaultToolsSupport(machine) : false;
    if (supported !== null) this.defaultSupport.set(machine, { at: Date.now(), supported });
    return supported;
  }

  /** Whether the host at `machine` applies per-member tool changes; null when it couldn't be asked. */
  private async takesMemberTools(machine: string): Promise<boolean | null> {
    const known = this.memberSupport.get(machine);
    if (known && Date.now() - known.at < HOST_SUPPORT_TTL_MS) return known.supported;
    const supported = await this.link?.memberToolsSupport(machine) ?? null;
    if (supported !== null) this.memberSupport.set(machine, { at: Date.now(), supported });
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
    return this.serial(this.hostChains, 'dismiss:' + id, async () => {
      current();
      const item = (await this.loadOutbox()).find(entry => entry.groupProjectId === id && entry.id === operationId && entry.attempt !== undefined);
      current();
      if (!item) return false;
      await this.archiveUnknown([item], current);
      return true;
    });
  }

  /** Persist UNKNOWN before releasing a held claim; no transport or replay is involved. */
  private async archiveUnknown(items: OutboxItem[], current?: () => void): Promise<void> {
    for (const item of items) {
      current?.();
      if (!await this.settle(item, { status: 'unknown', since: item.queuedAt, reason: UNKNOWN_WRITE }, current)) {
        current?.();
        throw new Error('Could not preserve the unknown outcome in history.');
      }
      current?.();
      await this.removeFromOutbox(new Set([item.id]), current);
    }
  }

  onOperationsChanged(listener: (groupProjectId: string) => void): () => void {
    this.operationListeners.add(listener);
    return () => { this.operationListeners.delete(listener); };
  }

  private emitOperations(groupProjectId: string): void {
    // A copy's board shows the posts waiting for its host.
    markBoardChanged([groupProjectId]);
    for (const listener of this.operationListeners) {
      try {
        withoutGroupWriteScope(() => listener(groupProjectId));
      } catch {
        // telemetry-exempt: a status listener failing must not fail the change
      }
    }
  }

  /**
   * `pairing`: the pairing with its host when the change was made. The change is bound to it, never to one
   * that began while it waited: checked when it is bound and again right before it is saved.
   */
  private enqueue(project: GroupProject, item: OutboxItem, pairing: () => boolean): Promise<void> {
    const fence = () => { if (!pairing()) throw new StaleAnswerError(); };
    return this.editOutbox((items) => {
      const unsent = items.filter(item => item.attempt === undefined);
      if (unsent.length >= OUTBOX_MAX_TOTAL || unsent.filter((i) => i.groupProjectId === project.id).length >= OUTBOX_MAX_PER_PROJECT) {
        throw new GroupProjectHostError('queue_full', `Too many changes are waiting for ${this.hostNameOf(project)}. Try again when it's back.`);
      }
      // Bound to the pairing with its host, still the one it was made under. Fails closed: a write that can't be bound isn't queued.
      fence();
      bindCreatedRecords('group-write', [{ key: item.id, peers: remotePeers([item.host]) }]);
      return { items: [...items, item], result: undefined };
    }, fence);
  }

  private async clearAttempts(batch: OutboxItem[], current?: () => void): Promise<void> {
    const ids = new Set(batch.map(item => item.id));
    await this.editOutbox(items => ({ items: items.map(item => {
      if (!ids.has(item.id)) return item;
      const { attempt: _attempt, ...queued } = item;
      return queued;
    }), result: undefined }), current);
  }

  /**
   * Whether a waiting write may still go to its host: it acts only under the pairing it was queued
   * under. One whose pairing has ended stays queued and listed, and is never sent, retried,
   * expired or removed automatically.
   */
  private writeActive(item: OutboxItem): boolean {
    return recordActive('group-write', item.id, remotePeers([item.host]));
  }

  /**
   * For cleanup that picked changes while their pairing held: throws once any of them no longer
   * may act, so each later save or removal (checked right before it commits) leaves them as they are.
   */
  private whileActive(items: readonly OutboxItem[], also: () => void = () => {}): () => void {
    return () => { also(); if (!items.every((item) => this.writeActive(item))) throw new StaleAnswerError(); };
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
    const link = this.link, sourceMachine = this.selfMachine();
    if (!link || !sourceMachine) return { notSent: true };
    // A change to a member's switches, or per tool to the defaults, goes only to a host that applies it as one.
    const refused: WriteResult[] = [];
    for (const [needs, takes] of [
      [changesSwitches, () => this.takesMemberTools(host)],
      [(write: WriteOp) => write.op === 'update' && changesDefaultTools(write.fields), () => this.takesDefaultTools(host)],
    ] as const) {
      if (!batch.some((item) => needs(item.write))) continue;
      const supported = await takes();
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
      await this.editOutbox(items => ({ items: items.map(item => ids.has(item.id) ? { ...item, ...batch.find(entry => entry.id === item.id)!, attempt } : item), result: undefined }));
    } catch {
      // telemetry-exempt: no transport ran, but a committed attempt must remain
      // unknown. Only an authoritative reload proving each original item unclaimed
      // may report queued; an unavailable file must not resurrect the stale cache.
      try {
        const stored = await this.loadOutbox();
        return { notSent: batch.every(item => stored.some(entry => entry.id === item.id && entry.attempt === undefined)) };
      } catch {
        // telemetry-exempt: the original durable intent remains uncertain, not failed.
        return { notSent: false };
      }
    }
    for (const item of batch) this.emitOperations(item.groupProjectId);
    try {
      if (this.link !== link || !link.connected(host) || !link.isMember(host)) { await this.clearAttempts(batch); return { notSent: true }; }
      // Checked last, right before the call: from here to the request leaving, both routes run
      // without waiting. A write whose pairing ended is not sent; it goes back to waiting, still
      // bound to that pairing, so a new pairing never sends it.
      if (!pairing() || !batch.every((item) => this.writeActive(item))) { await this.clearAttempts(batch); return { notSent: true }; }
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
        await this.keepAccepted(batch, results);
        await this.releaseHeld(batch, results, () => { if (!pairing()) throw new StaleAnswerError(); });
      }
      return { response: { v: 1, results: [...refused, ...results] }, notSent: false };
    } catch (error) {
      // Only the transport's explicit non-dispatch proof can make this queued again.
      if (error instanceof ControlRequestError && !error.indeterminate) { await this.clearAttempts(batch); return { notSent: true }; }
      return { notSent: false };
    }
  }

  /**
   * Flush definitely unsent operations only. Interrupted claims remain unknown across reconnect and restart.
   * `onlyIfChanged`: the registry is announced only when the queue changed, for the periodic pass (#4435).
   */
  flushOutbox(host: string, options: { onlyIfChanged?: boolean } = {}): Promise<void> {
    const queued = async () => (await this.loadOutbox()).filter((i) => i.host === host).map((i) => `${i.id}:${i.attempt !== undefined}`).join();
    return this.serial(this.hostChains, host, async () => {
      const before = options.onlyIfChanged ? await queued() : undefined;
      // The flush acts only under the pairing it started under: each step checks it after its waits,
      // right before it records a status or changes the outbox. A flush that outlives it stops there.
      const pairing = capturePairing(host);
      const fence = () => { if (!pairing()) throw new StaleAnswerError(); };
      try { await this.flushOutboxUnder(host, pairing, fence); } catch (err) {
        if (!(err instanceof StaleAnswerError)) throw err;
      }
      if (before === undefined || before !== await queued()) groupProjectRegistry.touch();
    }).then(() => this.syncFrom(host));
  }

  /** Refuse what has waited more than a day for a host that is still away; a flush does this itself (#4435). */
  expireOutbox(host: string): Promise<void> {
    return this.serial(this.hostChains, host, async () => {
      const pairing = capturePairing(host);
      const fence = () => { if (!pairing()) throw new StaleAnswerError(); };
      try {
        if (await this.expireOutboxUnder(host, fence)) groupProjectRegistry.touch();
      } catch (err) {
        if (!(err instanceof StaleAnswerError)) throw err;
      }
    });
  }

  private async expireOutboxUnder(host: string, fence: () => void): Promise<boolean> {
    // A write whose pairing ended never expires or goes: it stays for the person to handle.
    const expired = (await this.loadOutbox()).filter(i => i.host === host && i.attempt === undefined && this.writeActive(i) && Date.now() - Date.parse(i.queuedAt) > OUTBOX_EXPIRY_MS);
    for (const item of expired) { fence(); await this.recordRefusal(item, `It waited more than a day for ${this.link?.machineName(host) || 'its host'}.`, { assertCurrent: fence }); }
    fence();
    if (expired.length) await this.removeFromOutbox(new Set(expired.map(i => i.id)), fence);
    return expired.length > 0;
  }

  private async flushOutboxUnder(host: string, pairing: () => boolean, fence: () => void): Promise<void> {
    const blocked = new Set<string>();
    // A crash after a recorded answer but before removing its claim requires no POST.
    const answered = new Set((await this.loadSettled()).map(op => op.id));
    // A change whose pairing ended is kept as it is, answered or not.
    const removable = (await this.loadOutbox()).filter(item => item.host === host && answered.has(item.id) && this.writeActive(item));
    fence();
    if (removable.length) await this.removeFromOutbox(new Set(removable.map(item => item.id)), this.whileActive(removable, fence));
    for (;;) {
      await this.expireOutboxUnder(host, fence);
      const pending = await this.loadOutbox();
      // Unknown operations cannot silently become a new automatic attempt in their lane.
      // Neither can a write whose pairing ended: the writes after it in its lane wait behind it, in order.
      for (const item of pending) if (item.host === host && (item.attempt !== undefined || !this.writeActive(item))) blocked.add(writeLane(item));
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
          if (awaitingApproval.has(writeLane(item))) { fence(); await this.clearAttempts([item], fence); }
          blocked.add(writeLane(item)); continue;
        }
        if (result.status === 'needs_approval') {
          fence(); await this.clearAttempts([item], fence); blocked.add(writeLane(item)); awaitingApproval.add(writeLane(item)); continue;
        }
        if (result.status === 'refused') {
          fence(); await this.recordRefusal(item, result.reason, { assertCurrent: fence });
          if ((await this.loadSettled()).some(op => op.id === item.id)) answered.add(item.id);
        } else if (result.status === 'applied') {
          fence();
          if (item.write.op === 'post') noteLocalGroupRequestResult(item.id, item.groupProjectId, (result.result as BulletinMessage).id);
          if (await this.settle(item, { status: 'applied' }, fence)) answered.add(item.id);
          const unattributed = item.unattributed ?? [];
          fence();
          if (unattributed.length) await this.recordRefusal(item, `A saved change for ${unattributed.join(', ')} couldn't be applied: it wasn't clear which computer's agent it was for.`, { settle: false, assertCurrent: fence });
        }
      }
      fence();
      if (answered.size) await this.removeFromOutbox(answered, fence);
    }
  }

  /** Only an exact deterministic host record identifies a lost post. Absence and matching fields prove nothing. */
  /** `assertCurrent`: throws once the answer the board came from no longer holds; checked after every wait, before each write. */
  private async reconcileUnknown(host: string, assertCurrent?: () => void): Promise<void> {
    for (const item of await this.loadOutbox()) {
      if (item.host !== host || item.attempt?.version !== 1 || item.attempt.host !== host || !item.attempt.sourceMachine || item.write.op !== 'post') continue;
      // Sent under a pairing that has ended: a later pairing's board never settles it.
      if (!this.writeActive(item)) continue;
      const project = await this.replicaFor(item.groupProjectId);
      if (project?.host?.machine !== host) continue;
      const id = `msg_${Date.parse(item.queuedAt) || 0}_${createHash('sha256').update(`${item.attempt.sourceMachine}\u0000${item.id}`).digest('hex').slice(0, 12)}`;
      const message = await getBulletinBoard(item.groupProjectId).getMessageById(id);
      if (!message || message.body !== item.write.body || message.topic !== normalizeChannelName(item.write.topic) || message.sender !== item.write.sender) continue;
      assertCurrent?.();
      if (await this.settle(item, { status: 'applied' }, assertCurrent)) await this.removeFromOutbox(new Set([item.id]), assertCurrent);
    }
  }

  /**
   * A membership write queued before per-member entries were keyed by address (#3516)
   * names this computer's agents by bare id, which the host would drop. Rekey the ones
   * known to be this computer's; what can't be attributed is left out and returned.
   */
  private async qualifiedForReplay(item: QueuedWrite): Promise<{ item: QueuedWrite; unattributed: string[] }> {
    const self = this.selfMachine();
    if (item.write.op !== 'membership') return { item, unattributed: [] };
    if (!self) throw new Error('Membership qualification needs this computer’s identity.');
    try {
      const replica = await this.replicaFor(item.groupProjectId);
      if (!replica) throw new Error('Membership qualification needs its replica.');
      const [current, facts] = await Promise.all([readMembershipFile(item.groupProjectId, this.hostMachineOf(replica)), this.agentFacts()]);
      const { patch, unattributed } = qualifyQueuedPatch(item.write.patch, self, current, (id) => facts.has(id));
      return { item: { ...item, write: { op: 'membership', patch } }, unattributed };
    } catch (err) {
      // telemetry-exempt: leave the intent unsent until qualification can be preserved
      appLog('core:group-project', 'warn', 'Could not rekey a waiting membership write', { meta: { id: item.groupProjectId, error: err instanceof Error ? err.message : String(err) } });
      throw err;
    }
  }

  private async loadReplicaTombstones(): Promise<ReplicaTombstone[]> {
    if (!this.replicaTombstones) {
      this.replicaTombstones = (await readJsonFile(replicaTombstonesPath(), (): StoredList<ReplicaTombstone> => ({ version: 1, items: [] }), validateStoredList<ReplicaTombstone>)).items;
    }
    return this.replicaTombstones;
  }

  /** Recorded before a copy is dropped, so a late answer from its host can't bring it back. */
  /** False, writing nothing, when `current` says the answer it came from no longer holds. */
  private recordReplicaTombstone(tombstone: ReplicaTombstone, current: () => boolean = () => true): Promise<boolean> {
    return this.serial(this.fileChains, 'replica-tombstones', async () => {
      const now = Date.now();
      const items = [...(await this.loadReplicaTombstones())
        .filter((t) => !(t.groupProjectId === tombstone.groupProjectId && t.host === tombstone.host))
        .filter((t) => now - Date.parse(t.at) < TOMBSTONE_TTL_MS), tombstone].slice(-TOMBSTONE_MAX);
      if (!current()) return false;
      try {
        await writeJsonFile(replicaTombstonesPath(), { version: 1, items } satisfies StoredList<ReplicaTombstone>, { precondition: whileCurrent(current) });
      } catch (err) {
        if (err instanceof StaleAnswerError) return false;
        throw err;
      }
      this.replicaTombstones = items;
      return true;
    });
  }

  private forgetReplicaTombstone(id: string, host: string, current?: () => boolean): Promise<void> {
    return this.serial(this.fileChains, 'replica-tombstones', async () => {
      const items = (await this.loadReplicaTombstones()).filter((t) => !(t.groupProjectId === id && t.host === host));
      await writeJsonFile(replicaTombstonesPath(), { version: 1, items } satisfies StoredList<ReplicaTombstone>, { precondition: whileCurrent(current) });
      this.replicaTombstones = items;
    });
  }

  /**
   * Every group project removed here: deleted on this computer, or a copy
   * dropped (#3363). A Canvas save naming one of them has it taken out.
   */
  async removedGroupProjectIds(): Promise<string[]> {
    const ids = new Set((await this.loadTombstones()).map((t) => t.groupProjectId));
    for (const t of await this.loadReplicaTombstones()) ids.add(t.groupProjectId);
    return [...ids];
  }

  /** Dropped copies whose Canvas cards and wires haven't been removed yet (a crash or failure since). */
  async pendingViewPurges(): Promise<string[]> {
    return (await this.loadReplicaTombstones()).filter((t) => !t.viewsPurged).map((t) => t.groupProjectId);
  }

  /** A dropped copy's cards, wires and guidance are gone. */
  markViewsPurged(id: string): Promise<void> {
    return this.serial(this.fileChains, 'replica-tombstones', async () => {
      const items = (await this.loadReplicaTombstones()).map((t) => (t.groupProjectId === id ? { ...t, viewsPurged: true } : t));
      await writeJsonFile(replicaTombstonesPath(), { version: 1, items } satisfies StoredList<ReplicaTombstone>);
      this.replicaTombstones = items;
    });
  }

  /** Catch up every copy held of `host`'s group projects, and learn of new ones. One catch-up per host at a time. */
  syncFrom(host: string): Promise<void> {
    return this.serial(this.syncChains, host, () => this.syncFromNow(host));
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
    const pairing = capturePairing(host);
    const response = await this.link.sync(host, { v: 1, known });
    try { await this.applySyncAnswer(host, response, held, known, pairing); } catch (err) {
      // Dropped whole from the first step that found its pairing gone: what is saved stays as it is.
      if (!(err instanceof StaleAnswerError)) throw err;
    }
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
    await this.reconcileUnknown(host, () => { if (!pairing()) throw new StaleAnswerError(); });
  }

  private async markSynced(id: string, current?: () => boolean): Promise<void> {
    await writeJsonFile(replicaStatePath(id), { version: 1, syncedAt: new Date().toISOString() } satisfies ReplicaState, { precondition: whileCurrent(current) });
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
      const dropped = (await this.loadReplicaTombstones()).find((t) => t.groupProjectId === id && t.host === host);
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
          meta: { groupProjectId: id, host, error: err instanceof Error ? err.message : String(err) },
        });
        groupProjectRegistry.touch();
        return;
      }
      const previous = existingState.seq;
      const existingIncarnation = existingState.boardIncarnation;
      const incomingIncarnation = snapshot.boardIncarnation;
      const fromWrongHost = !!existingRecord?.host?.machine && existingRecord.host.machine !== host;
      if (fromWrongHost || (existingIncarnation !== undefined && incomingIncarnation === undefined)) {
        const mismatchState: HostState = {
          version: 1,
          seq: existingState.seq,
          ...(existingIncarnation !== undefined && { boardIncarnation: existingIncarnation }),
          ...(existingIncarnation !== undefined && {
            incarnationMismatch: {
              expected: existingIncarnation,
              observed: fromWrongHost ? `host:${host}` : 'missing',
              at: new Date().toISOString(),
            },
          }),
        };
        await writeJsonFile(hostStatePath(id), mismatchState, { precondition: whileCurrent(current) });
        this.hostStates.set(id, mismatchState);
        appLog('core:group-project', 'warn', 'Held replica group project delivery due to mismatched or missing board incarnation', {
          meta: { groupProjectId: id, host, fromWrongHost },
        });
        groupProjectRegistry.touch();
        this.emit({ groupProjectId: id, seq: existingState.seq, part: 'record' });
        return;
      }
      // The board's authoritative host rotated boardIncarnation with a strictly newer seq (e.g. clearAll): adopt it as a clear instead of wedging.
      // A different incarnation with snapshot.seq <= previous (e.g. a host backup restore) must hold fail-closed rather than be adopted as a clear.
      const incarnationDiffers = existingIncarnation !== undefined && incomingIncarnation !== undefined && incomingIncarnation !== existingIncarnation;
      const hostCleared = incarnationDiffers && snapshot.seq > previous;
      if (!hostCleared && previous > 0 && snapshot.seq < previous) {
        this.rollbackHolds.set(id, {
          code: 'board_rollback',
          reason: 'Automatic delivery is held because the host sent an older board sequence than this copy already recorded.',
          since: new Date().toISOString(),
        });
        appLog('core:group-project', 'warn', 'Held replica group project delivery due to board sequence rollback', {
          meta: { groupProjectId: id, host, previous, received: snapshot.seq },
        });
        groupProjectRegistry.touch();
        this.emit({ groupProjectId: id, seq: previous, part: 'record' });
        return;
      }
      if (incarnationDiffers && !hostCleared) {
        const mismatchState: HostState = {
          version: 1,
          seq: existingState.seq,
          boardIncarnation: existingIncarnation,
          incarnationMismatch: {
            expected: existingIncarnation,
            observed: incomingIncarnation,
            at: new Date().toISOString(),
          },
        };
        await writeJsonFile(hostStatePath(id), mismatchState, { precondition: whileCurrent(current) });
        this.hostStates.set(id, mismatchState);
        appLog('core:group-project', 'warn', 'Held replica group project delivery due to non-advancing board incarnation change', {
          meta: { groupProjectId: id, host, previous, received: snapshot.seq },
        });
        groupProjectRegistry.touch();
        this.emit({ groupProjectId: id, seq: existingState.seq, part: 'record' });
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
        this.replicaIntegrityHolds.set(id, { code: 'invalid_post_id', reason: invalidReason, since: new Date().toISOString() });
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
      const arrived = hostCleared
        ? [...new Set(snapshot.board.messages.map((m) => m.seq ?? 0).filter((n) => n > 0))].sort((x, y) => x - y)
        : previous > 0
          ? [...new Set(snapshot.board.messages.map((m) => m.seq ?? 0).filter((n) => n > previous))].sort((x, y) => x - y)
          : [];
      for (const seqArrived of arrived) this.emit({ groupProjectId: id, seq: seqArrived, part: 'board' });
      if (arrived.length === 0) this.emit({ groupProjectId: id, seq: snapshot.seq, part: 'board' });
    });
  }

  /** Drop this computer's copy: deleted on the host, or no longer shared. Writes waiting for it are refused, except those whose pairing ended: they stay. */
  private purgeReplica(id: string, reason: string, current: () => boolean = () => true): Promise<void> {
    // Every step checks the answer still holds after its waits, right before it writes or removes anything.
    let fence = () => { if (!current()) throw new StaleAnswerError(); };
    return this.run(id, async () => {
      const project = await groupProjectRegistry.get(id);
      if (!project || !this.isReplica(project)) return;
      const last = await this.view(project);
      // Changes whose pairing ended stay as they are, for a person to handle.
      const pending = (await this.loadOutbox()).filter(i => i.groupProjectId === id && this.writeActive(i));
      // From here each save or removal also needs every change picked to still be active.
      fence = this.whileActive(pending, fence);
      fence();
      await this.archiveUnknown(pending.filter(i => i.attempt !== undefined), fence);
      const waiting = pending.filter(i => i.attempt === undefined);
      for (const item of waiting) {
        fence();
        await this.recordRefusal(item, reason, { assertCurrent: fence });
      }
      fence();
      await this.removeFromOutbox(new Set(waiting.map((i) => i.id)), fence);
      fence();
      // Checked again inside, after the registry's own wait, right before the record goes.
      await groupProjectRegistry.delete(id, current);
      fence();
      await groupProjectRegistry.flush();
      this.hostStates.delete(id);
      this.rollbackHolds.delete(id);
      this.replicaIntegrityHolds.delete(id);
      this.hostNotices.delete(id);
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
        const pending = (await this.loadOutbox()).filter(i => i.groupProjectId === project.id && this.writeActive(i));
        // If one of them stops being active meanwhile, nothing more is recorded or removed for them.
        const fence = this.whileActive(pending);
        try {
          await this.archiveUnknown(pending.filter(i => i.attempt !== undefined), fence);
          const waiting = pending.filter(i => i.attempt === undefined);
          for (const item of waiting) { fence(); await this.recordRefusal(item, `${this.hostNameOf(project)} left your network.`, { assertCurrent: fence }); }
          fence();
          await this.removeFromOutbox(new Set(waiting.map((i) => i.id)), fence);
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

  /** Writes from another computer in the network, applied or refused here in order. */
  applyRemoteWrites(machine: string, request: WriteRequest, authority?: GroupWriteAuthority): Promise<WriteResponse> {
    const sender = machine.toLowerCase();
    authority?.assertRequest();
    // Own-host writes use the local path. A network self-loop must never turn
    // a qualified policy subject into a bare host-relative membership subject.
    if (sender === this.selfMachine()) return Promise.resolve({ v: 1, results: request.writes.map(item => ({
      id: item.id, status: 'refused', reason: 'A network group write cannot originate from this host. Use the local write path.',
    })) });
    const writes = authority ? structuredClone(request.writes) : request.writes;
    const admissions = authority ? writes.map(item => {
      authority.assertRequest();
      const link = this.link, generation = this.writeGeneration;
      const address = item.author.agentId ? formatAgentAddress({ agentId: parseAgentAddress(item.author.agentId).agentId, machine: sender }) : undefined;
      const policy = address ? canonical(callerGrants(address)) : undefined;
      const revision = address ? getAgentGrantRevision(address) : undefined;
      const identity = () => {
        authority.assertRequest();
        if (this.link !== link || this.writeGeneration !== generation) throw new Error('group_write_authority_retired');
      };
      const original = () => {
        identity();
        if (address && (canonical(callerGrants(address)) !== policy || getAgentGrantRevision(address) !== revision)) throw new Error('group_write_authority_retired');
      };
      return { key: authority.key, assertOperation: () => { authority.assertOperation(); original(); },
        assertRequest: original, assertDepartureIdentity: identity };
    }) : undefined;
    return this.serial(this.senderChains, sender, async () => {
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

  private async loadApplied(): Promise<AppliedWrite[]> {
    if (!this.appliedWrites) {
      const stored = await readJsonFile(networkAppliedPath(), (): AppliedStore => ({ version: 1, items: [], watermarks: {} }), value => {
        const list = validateStoredList<AppliedWrite>(value);
        const watermarks = (value as AppliedStore).watermarks ?? {};
        if (!watermarks || typeof watermarks !== 'object' || Array.isArray(watermarks)
          || Object.values(watermarks).some(time => typeof time !== 'number' || !Number.isFinite(time))) throw new Error('The write receipt watermark is unreadable.');
        return { ...list, watermarks };
      });
      this.appliedWrites = stored.items;
      this.appliedWatermarks = stored.watermarks;
    }
    return this.appliedWrites;
  }

  /** Atomically make bounded room and advance each evicted sender's replay barrier. */
  private async saveAppliedRecord(record: AppliedWrite, check?: () => void): Promise<void> {
    await this.serial(this.fileChains, 'applied', async () => {
      const now = Date.now(), current = await this.loadApplied();
      const replacing = current.some(item => item.machine === record.machine && item.id === record.id);
      const marks = { ...this.appliedWatermarks };
      const advance = (item: AppliedWrite) => {
        const time = receiptQueueTime(item);
        if (!Number.isFinite(time)) throw new Error('The old receipt cannot be safely retired.');
        marks[item.machine] = Math.max(marks[item.machine] ?? -Infinity, time);
      };
      const items = current.filter(item => {
        if (item.machine === record.machine && item.id === record.id) return false;
        if (!protectedReceipt(item, now) && now - Date.parse(item.at) >= (item.provenance ? APPLIED_RETENTION_MS : APPLIED_TTL_MS)) { advance(item); return false; }
        return true;
      });
      while (items.length >= APPLIED_MAX) {
        let oldest = -1;
        for (let index = 0; index < items.length; index++) {
          if (protectedReceipt(items[index], now)) continue;
          if (oldest < 0 || Date.parse(items[index].at) < Date.parse(items[oldest].at)) oldest = index;
        }
        if (oldest < 0) throw new GroupProjectHostError('queue_full', 'All native write receipts are pending or uncertain; this write was not started.');
        advance(items[oldest]); items.splice(oldest, 1);
      }
      if (!replacing && receiptQueueTime(record) <= (marks[record.machine] ?? -Infinity)) throw outcomeUnknown('This request predates the sender replay watermark. It was not repeated; its old outcome is unavailable.');
      // Once a watermark's entire original request window is expired, the age fence suffices.
      for (const [machine, time] of Object.entries(marks)) if (now - time > APPLIED_TTL_MS + WRITE_FUTURE_SKEW_MS) delete marks[machine];
      const precondition = check ? { prepare: async () => { check(); }, check } : undefined;
      await writeJsonFile(networkAppliedPath(), { version: 1, items: [...items, record], watermarks: marks } satisfies AppliedStore, precondition ? { precondition } : {});
      this.appliedWrites = [...items, record]; this.appliedWatermarks = marks;
    });
  }

  /**
   * Each write is answered once: its answer is saved, and a write sent again
   * (its response was lost) gets the same answer. A post made before a crash
   * that lost its answer is found by its message id, made from the write's.
   */
  private async applyRemoteWriteOnce(machine: string, item: QueuedWrite, authority?: GroupWriteAuthority): Promise<WriteResult> {
    if (authority) return this.run(item.groupProjectId, async () => {
      const refused = (reason: string): WriteResult => ({ id: item.id, status: 'refused', reason });
      authority.assertRequest();
      const now = Date.now(), age = now - Date.parse(item.queuedAt);
      if (Number.isFinite(age) && age < -WRITE_FUTURE_SKEW_MS) {
        // A clock rollback can make a previously admitted identity look future-dated.
        // Only an absent receipt proves that this refusal precedes its first claim.
        const known = (await this.loadApplied()).some(record => record.machine === machine && record.id === item.id);
        authority.assertRequest();
        if (known || Date.parse(item.queuedAt) <= (this.appliedWatermarks[machine] ?? -Infinity)) throw outcomeUnknown('The sender clock is ahead and the original write may have been admitted. No effects were repeated.');
        return refused('The sender clock is more than 30 seconds ahead of this host. No write was admitted.');
      }
      if (!Number.isFinite(age) || age >= APPLIED_TTL_MS) throw outcomeUnknown('The original write is expired or unavailable; it was not resubmitted.');
      const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
      const payloadHash = hash(item);
      const address = item.author.agentId ? formatAgentAddress({ agentId: parseAgentAddress(item.author.agentId).agentId, machine }) : undefined;
      const policy = () => address ? hash(callerGrants(address)) : undefined;
      const policyRevision = () => address ? getAgentGrantRevision(address) : undefined;
      const earlier = (await this.loadApplied()).find((record) => record.machine === machine && record.id === item.id);
      authority.assertRequest();
      if (earlier && (!earlier.provenance || earlier.provenance.authorityKey !== authority.key || earlier.provenance.payloadHash !== payloadHash
        || earlier.provenance.policy !== policy() || earlier.provenance.policyRevision !== policyRevision())) {
        throw outcomeUnknown('The original write authority or operation changed; no operation was resubmitted.');
      }
      if (!earlier && Date.parse(item.queuedAt) <= (this.appliedWatermarks[machine] ?? -Infinity)) throw outcomeUnknown('This request predates the sender replay watermark; no operation was repeated.');
      const provenance: WriteProvenance = earlier?.provenance ? { ...earlier.provenance, phase: 'claimed' }
        : { version: 1, authorityKey: authority.key, payloadHash, phase: 'claimed', policy: policy(), policyRevision: policyRevision() };
      const link = this.link, generation = this.writeGeneration;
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
          if (this.link !== link || this.writeGeneration !== generation || !this.link?.isMember(machine) || !pairingCurrent()
            || policy() !== provenance.policy || policyRevision() !== provenance.policyRevision
            || membership && memberAddress && memberWitness(membership, memberAddress) !== provenance.memberWitness) throw new Error('The original group write authority was retired.');
          if (scope.targetPrepared) {
            const project = groupProjectRegistry.getSync(item.groupProjectId);
            if (!project || this.isReplica(project) || project.scope?.reach !== 'network') throw new Error('The original group project is no longer available.');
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
          if (!scope.active || !verifiedDepartures.has(departed) || !membership || !project || this.isReplica(project)
            || project.scope?.reach !== 'network' || this.link !== link || this.writeGeneration !== generation
            || !this.link?.isMember(machine)
            || membership.explicit.some(entry => entry.address === departed) && !membership.excluded.some(entry => entry.address === departed)) {
            throw new Error('The original verified departure is no longer current.');
          }
        },
      };
      if (earlier && earlier.provenance?.phase !== 'settled') throw outcomeUnknown();
      if (earlier && earlier.result.status !== 'needs_approval') return withGroupWriteScope(scope, async () => {
        const project = await this.requireProject(item.groupProjectId);
        scope.targetPrepared = true;
        if (address) {
          const [members, current] = await Promise.all([this.resolveMembers(project.id), this.getMembership(project.id)]);
          if (current.excluded.some(entry => entry.address === address)
            || !members.some(member => member.address === address) && !current.explicit.some(entry => entry.address === address)) throw outcomeUnknown('The original group membership is unavailable; no operation was resubmitted.');
          scope.bindMembership?.(current, address);
        }
        scope.check();
        return earlier.result;
      });
      const persist = async (result: WriteResult, phase: WriteProvenance['phase']) => this.saveAppliedRecord({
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
        catch { result = refused(scope.effects.size ? 'The native write outcome is unknown; no effects will be repeated.' : 'The original authority retired before a native change; no operation was resubmitted.'); }
        if (result.status === 'applied') {
          try { await groupProjectRegistry.flush(); await getBulletinBoard(item.groupProjectId).flush(); }
          catch { uncertain = true; result = refused('Native changes were admitted but their durable outcome is unknown. No effects will be repeated; inspect the original host.'); }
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
    const earlier = (await this.loadApplied()).find((a) => a.machine === machine && a.id === item.id);
    if (earlier?.provenance && earlier.provenance.phase !== 'settled') throw outcomeUnknown();
    if (earlier && earlier.result.status !== 'needs_approval') return earlier.result;
    if (!earlier && Date.parse(item.queuedAt) <= (this.appliedWatermarks[machine] ?? -Infinity)) throw outcomeUnknown('This request predates the sender replay watermark.');

    const result = await this.applyRemoteWrite(machine, item, earlier?.result.status === 'needs_approval' ? earlier.result.requestId : undefined);
    if (result.status === 'applied') {
      // Durable before it's answered: a failed flush answers nothing, saves no receipt, and the
      // sender sends the write again with the same id.
      await groupProjectRegistry.flush();
      await getBulletinBoard(item.groupProjectId).flush();
    }
    await this.saveAppliedRecord({ machine, id: item.id, queuedAt: item.queuedAt, result, at: new Date().toISOString() });

    return result;
  }

  /**
   * Who may make a remote write (#3363, fails closed). An agent on the sending
   * computer must be a member; anything beyond posting is the grants' to allow
   * (#3360 registers the gate), and without a gate only posting is. The person
   * may (their computers already control each other). A computer's own
   * housekeeping (channels, its agents' inboxes, its agents' membership
   * entries, its agents' join and leave notes) covers only its own agents.
   */
  /**
   * A change from another computer takes effect on this computer's live bindings
   * at once, for the tools it turns off. It turns nothing on.
   */
  private turnOffHere(project: GroupProject, membership: GroupProjectMembership): void {
    for (const binding of bindingManager.getAllBindings()) {
      if (binding.targetKind !== 'group-project' || binding.targetId !== project.id) continue;
      const off = knownGroupProjectTools(ownDisabledTools(membership, this.addressOf(project, binding.agentId), this.hostMachineOf(project)));
      const live = binding.disabledTools ?? [];
      const stricter = [...new Set([...live, ...off])];
      if (stricter.length > live.length) bindingManager.setDisabledTools(binding.agentId, project.id, stricter);
    }
  }

  private async authorizeRemote(project: GroupProject, machine: string, item: QueuedWrite, approvalRequestId?: string): Promise<string | RemoteWritePending | undefined> {
    const { author, write } = item;
    if (author.agentId !== undefined) {
      const parsed = parseAgentAddress(author.agentId);
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(parsed.agentId)) return 'Invalid agent author.';
      if (parsed.machine && parsed.machine !== machine) return 'An agent author must belong to the authenticated computer.';
      const address = memberAddress(parsed.agentId, machine, this.hostMachineOf(project));
      const [members, membership] = await Promise.all([this.resolveMembers(project.id), this.getMembership(project.id)]);
      const isMember = !membership.excluded.some((entry) => entry.address === address) && groupMemberActive(project.id, address)
        && (members.some((m) => m.address === address) || membership.explicit.some((e) => e.address === address));
      currentGroupWriteScope(project.id)?.bindMembership?.(membership, address);
      assertGroupWriteCurrent(project.id);
      // Before the grant gate, which may ask the person here about it.
      const tool = writeToolSwitch(write);
      if (tool === undefined) return 'This computer can’t check that kind of change.';
      if (tool && ownDisabledTools(membership, address, this.hostMachineOf(project)).includes(tool)) return turnedOffMessage(tool);
      const action = REMOTE_ACTION[write.op];
      if (this.remoteWriteGate) return this.remoteWriteGate({ project, machine, write: item, address, isMember, action, approvalRequestId, assertAuthorized: () => {
        assertGroupWriteCurrent(project.id);
        if (!this.link?.isMember(machine)) throw new Error('The sending computer is no longer a network member.');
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
    const hostMachine = this.hostMachineOf(project);
    const members = new Set([...await this.resolveMembers(project.id), ...current.explicit, ...patch.addExplicit].map((entry) => entry.address));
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
    if ((await this.loadTombstones()).some((t) => t.groupProjectId === id)) return refuse('This group project was deleted.');
    const project = await groupProjectRegistry.get(id);
    if (!project) return refuse('This group project no longer exists.');
    if (this.isReplica(project)) return refuse('This computer is not its host.');
    if (project.scope?.reach !== 'network') return refuse('This group project is no longer shared with your network.');
    const scope = currentGroupWriteScope(id);
    if (scope) scope.targetPrepared = true;
    check?.();
    const denied = await this.authorizeRemote(project, machine, item, approvalRequestId).catch((err: unknown) => `Not allowed: ${err instanceof Error ? err.message : String(err)}`);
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
          // The same write always makes the same message, so a replay after a crash finds it.
          const messageId = `msg_${Date.parse(item.queuedAt) || 0}_${createHash('sha256').update(`${machine}\u0000${item.id}`).digest('hex').slice(0, 12)}`;
          result = await this.post(id, write.sender, write.topic, write.body, { messageId, remoteOrigin: true, urgent: write.urgent, author: { ...item.author, ...(item.author.agentId && { agentId: this.memberAddress(project, parseAgentAddress(item.author.agentId).agentId, machine) }) } });
          break;
        }
        case 'deleteMessage':
          result = await this.deleteMessage(id, write.topic, write.messageId);
          break;
        case 'deleteTopic':
          if (normalizeChannelName(write.topic) === 'system') return refuse('The system channel can\'t be deleted.');
          result = await this.deleteTopic(id, write.topic);
          break;
        case 'setTopicProtected':
          await this.setTopicProtected(id, write.topic, write.isProtected);
          break;
        case 'update':
          await this.update(id, write.fields);
          // Says the per-tool default changes were applied, not dropped.
          if (write.fields.defaultTools) result = { defaultTools: 1 };
          break;
        case 'membership': {
          if ((!system && ['autoJoin', 'includeLinkedComputers', 'membershipPolicy'].some((key) => key in write.patch.set))
            || write.patch.addExplicit.some((entry) => entry.autoProject !== undefined)) return refuse('Only the computer that holds this group project can change automatic membership.');
          const { membership: saved } = await this.updateMembership(id, async (draft) => {
            const patch = system ? patchForMachine(write.patch, machine, draft) : structuredClone(write.patch);
            if (draft.membershipPolicy === 'project-3546' && project.scope?.level === 'project') {
              const linked = await linkedAgents(project.scope, this.selfMachine(), (fp) => this.isNetworkMember(fp));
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
              const name = this.link?.machineName(machine) || 'that computer';
              throw new GroupProjectHostError('refused', `This would turn tools back on that are off on this group project. Update Clubhouse on ${name}, or if it’s up to date, change the switch there again.`);
            }
            // A subscription comes with no agent as its author, so it is checked by whose it is.
            const hostMachine = this.hostMachineOf(project);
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
          await this.ensureChannels(id);
          break;
        case 'ensureInbox': {
          // A computer speaks for its own agents only.
          const address = canonicalMemberAddress(write.address, this.hostMachineOf(project));
          if (parseAgentAddress(address).machine !== machine) return refuse('An inbox can only be claimed for an agent on the computer asking.');
          result = await this.ensureInbox(id, write.agentName, address);
          break;
        }
      }
      return { id: item.id, status: 'applied', seq: await this.seqOf(id), ...(result !== undefined && { result }) };
    } catch (err) {
      // telemetry-exempt: answered to the sending computer, which shows it to the author
      return refuse(err instanceof Error ? err.message : String(err));
    }
  }

  // ── Persistence ──────────────────────────────────────────────────────────

  flushRegistry(): Promise<void> {
    return groupProjectRegistry.flush();
  }

  flushBoards(): Promise<void> {
    return flushAllBulletinBoards();
  }

  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** For testing: forget cached state (files are untouched). */
  _resetForTesting(): void {
    this.queues.clear();
    this.hostStates.clear();
    this.rollbackHolds.clear();
    this.replicaIntegrityHolds.clear();
    this.hostNotices.clear();
    this.admissionBatches.clear();
    this.tombstones = null;
    this.reconciled = null;
    this.listeners.clear();
    this.memberResolver = null;
    this.deliveryMemberResolver = null;
    this.deliveryHoldProvider = null;
    this.membershipInventoryListeners.clear();
    this.link = null;
    this.remoteWriteGate = null;
    this.outbox = null;
    this.outboxReadRequired = false;
    this.refusals = null;
    this.kept = null;
    this.memberSupport.clear();
    this.defaultSupport.clear();
    this.hostChains.clear();
    this.syncChains.clear();
    this.fileChains.clear();
    this.senderChains.clear();
    this.replicaTombstones = null;
    this.appliedWrites = null;
    this.appliedWatermarks = {};
    this.settled = null;
    this.accepted = null;
    this.operationListeners.clear();
  }
}

export const groupProjectHost = new GroupProjectHostService();

// Bind migration writes to this registry's host (also when several hosts share a process in tests).
groupProjectRegistry.setMigrationHost?.(groupProjectHost);
