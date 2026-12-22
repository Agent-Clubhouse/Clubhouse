/**
 * Network group projects over Annex (#3363): what member computers send each
 * other. The host keeps the truth; other computers keep a cached copy that
 * follows the host's sequence numbers, and send writes to the host, queued
 * while it is away.
 *
 * Routes, on the main TLS port over pinned mTLS, between computers in the
 * network only:
 * - `POST /api/v1/network/group-projects/sync`: catch up from the host.
 * - `POST /api/v1/network/group-projects/write`: writes for the host to apply or refuse, in order.
 * - `POST /api/v1/network/group-projects/changed`: the host's notice that something changed.
 * - `POST /api/v1/network/group-projects/create`: a person on another computer asks to create a group project here (#3547).
 * - `POST /api/v1/network/group-projects/create-capabilities`: whether this computer takes those; an older one answers 404.
 */
import type {
  BulletinMessage, GroupProject, GroupProjectMembership, GroupProjectTombstone,
} from './group-project-types';
import { isValidBoardIncarnation, isValidPostId } from './group-project-identity';
import { getDefaultGroupProjectDisabledToolsFromMetadata, knownGroupProjectTools } from './group-project-permissions';

export const GROUP_PROJECT_NETWORK_VERSION = 1;

const SHOWN_REASON_MAX = 300;

/**
 * A refusal's text, which another computer may have written, tidied for display:
 * one bounded line of whole characters, without controls that reorder text or
 * take no width. Display hardening only; it doesn't judge what the text says.
 */
export function shownReason(reason: string): string {
  const line = reason.slice(0, 4000)
    // Half of a surrogate pair, from malformed text or the cut above.
    .replace(/\p{Cs}/gu, '�')
    // Control characters and line or paragraph separators.
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    // Direction controls and characters with no width.
    .replace(/\p{Bidi_Control}|\u{180E}|[\u{200B}-\u{200D}]|[\u{2060}-\u{2064}]|[\u{206A}-\u{206F}]|\u{FEFF}/gu, '')
    .replace(/(^|[\s('"=:])(?:~?\/|[A-Za-z]:\\|\\\\)[^\s)'"]+/g, '$1(a file)')
    .trim();
  if (line.length <= SHOWN_REASON_MAX) return line;
  // The cut falls between code points, never through one.
  return `${line.slice(0, SHOWN_REASON_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

export const GROUP_PROJECT_SYNC_PATH = '/api/v1/network/group-projects/sync';
export const GROUP_PROJECT_WRITE_PATH = '/api/v1/network/group-projects/write';
export const GROUP_PROJECT_CHANGED_PATH = '/api/v1/network/group-projects/changed';
export const GROUP_PROJECT_CREATE_PATH = '/api/v1/network/group-projects/create';
export const GROUP_PROJECT_CREATE_CAPABILITIES_PATH = '/api/v1/network/group-projects/create-capabilities';
/** The version of remote create a host takes. Additive: a later host keeps answering version 1. */
export const GROUP_PROJECT_REMOTE_CREATE_VERSION = 1;
export const GROUP_PROJECT_NAME_MAX = 100;

/** The board as the host has it, from a sequence number on. */
export interface ReplicaBoard {
  /** Messages with a sequence number after the one the caller has (all of them on a first sync). */
  messages: BulletinMessage[];
  /** Every message id the board still holds, by topic, so the copy drops what the host removed. */
  ids: Record<string, string[]>;
  protectedTopics: string[];
  inboxOwners: Record<string, string>;
}

/** One group project as its host has it now. */
export interface ReplicaSnapshot {
  record: GroupProject;
  seq: number;
  /** Immutable 128-bit hex identifying this hosted board instance. Absent only from older hosts. */
  boardIncarnation?: string;
  membership: GroupProjectMembership;
  board: ReplicaBoard;
}

export interface SyncRequest {
  v: 1;
  /** The sequence number this computer has for each group project it holds a copy of. */
  known: Record<string, number>;
}

export interface SyncResponse {
  v: 1;
  /** Network group projects the host holds that changed since `known`. */
  projects: ReplicaSnapshot[];
  /** Ids the host still holds unchanged. A copy the host neither lists nor tombstones is no longer shared. */
  unchanged: string[];
  tombstones: GroupProjectTombstone[];
}

/** A change to membership, applied by the host onto its own current record. */
export interface MembershipPatch {
  addExplicit: GroupProjectMembership['explicit'];
  removeExplicit: string[];
  addExcluded: GroupProjectMembership['excluded'];
  removeExcluded: string[];
  /** Other fields set to these values (`autoJoin`, policy fields). */
  set: Record<string, unknown>;
  /**
   * Members' tool switches as changes, by address, which the host applies to
   * its current lists. Sent only to a host that says it takes them: an older
   * one would drop the field.
   */
  memberTools?: Record<string, MemberSwitchChange>;
}

/** The tools one change turns off and on for a member. */
export interface MemberToolChange { off: string[]; on: string[] }

/**
 * A member's change as a copy sends it. `held`: what the member's connection on
 * that computer has off, sent when the copy sees no list of its own for it. It
 * is only ever added, so the member's list at the host starts no looser.
 */
export interface MemberSwitchChange extends MemberToolChange { held?: string[] }

/** What is off for a member with no list of its own: the group project's default tools. */
export function defaultMemberToolsOff(metadata: Record<string, unknown> | undefined): string[] {
  const tools = metadata?.defaultDisabledTools;
  return Array.isArray(tools) && tools.every((tool) => typeof tool === 'string') ? [...tools as string[]] : [];
}

/** Whether going from `from` to `to` turns a tool back on for any member. */
export function removesMemberTools(from: GroupProjectMembership, to: GroupProjectMembership, defaultTools: readonly string[]): boolean {
  const addresses = new Set([...Object.keys(from.disabledTools ?? {}), ...Object.keys(to.disabledTools ?? {})]);
  return [...addresses].some((address) => {
    const after = new Set(to.disabledTools?.[address] ?? defaultTools);
    return (from.disabledTools?.[address] ?? defaultTools).some((tool) => !after.has(tool));
  });
}

/** A host's list for a member after a change: what it had, plus `held` and `off`, less `on`. */
export function applyMemberToolChange(current: readonly string[], change: MemberSwitchChange): string[] {
  const on = new Set(change.on);
  return [...new Set([...current, ...change.held ?? [], ...change.off])].filter((tool) => !on.has(tool));
}

const DEFAULT_TOOL_KEYS = ['defaultDisabledTools', 'defaultDisabledToolsVersion'] as const;

/** The default tools a group project's saved record turns off; none when it has no list. */
export function savedDefaultToolsOff(metadata: Record<string, unknown> | undefined): string[] {
  return Array.isArray(metadata?.defaultDisabledTools) ? getDefaultGroupProjectDisabledToolsFromMetadata(metadata) : [];
}

/** Whether an update touches the default tools, per tool or as a whole list. */
export function changesDefaultTools(fields: GroupProjectUpdateFields): boolean {
  return fields.defaultTools !== undefined || DEFAULT_TOOL_KEYS.some((key) => fields.metadata !== undefined && key in fields.metadata);
}

/** Whether saving `fields` over `metadata` would turn a default tool back on. */
export function removesDefaultTools(metadata: Record<string, unknown> | undefined, fields: GroupProjectUpdateFields): boolean {
  const after = new Set(savedDefaultToolsOff({ ...metadata, ...fields.metadata }));
  return savedDefaultToolsOff(metadata).some((tool) => !after.has(tool));
}

/**
 * A whole default list as a per-tool change: it turns off what it names, and on
 * only what `turnOn` names. Without a default list, `fields` is as it was.
 */
export function perToolDefaults(metadata: Record<string, unknown> | undefined, fields: GroupProjectUpdateFields, turnOn: readonly string[]): GroupProjectUpdateFields {
  if (fields.defaultTools !== undefined || !changesDefaultTools(fields)) return fields;
  const off = savedDefaultToolsOff({ ...metadata, ...fields.metadata });
  const { metadata: given, ...rest } = fields;
  const kept = Object.entries(given ?? {}).filter(([key]) => !(DEFAULT_TOOL_KEYS as readonly string[]).includes(key));
  return {
    ...rest,
    ...(kept.length > 0 && { metadata: Object.fromEntries(kept) }),
    defaultTools: { off, on: [...new Set(turnOn)].filter((tool) => !off.includes(tool)) },
  };
}

/** `defaultTools`: per-tool default switch changes, merged into the host's current defaults. */
export interface GroupProjectUpdateFields {
  name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>;
  defaultTools?: MemberToolChange;
}

export type WriteOp =
  | { op: 'post'; sender: string; topic: string; body: string; urgent?: boolean }
  | { op: 'deleteMessage'; topic: string; messageId: string }
  | { op: 'deleteTopic'; topic: string }
  | { op: 'setTopicProtected'; topic: string; isProtected: boolean }
  | { op: 'update'; fields: GroupProjectUpdateFields }
  | { op: 'membership'; patch: MembershipPatch }
  | { op: 'ensureChannels' }
  | { op: 'ensureInbox'; agentName: string; address: string };

/** Who asked for a write: an agent on the sending computer, or the person. */
export interface WriteAuthor {
  agentId?: string;
  label: string;
}

export interface QueuedWrite {
  id: string;
  groupProjectId: string;
  author: WriteAuthor;
  queuedAt: string;
  write: WriteOp;
}

export interface WriteRequest {
  v: 1;
  writes: QueuedWrite[];
}

export type WriteResult =
  | { id: string; status: 'applied'; seq: number; result?: unknown }
  | { id: string; status: 'refused'; reason: string }
  | { id: string; status: 'needs_approval'; requestId: string; expiresAt: string };

export interface WriteResponse {
  v: 1;
  results: WriteResult[];
}

export interface ChangedNotice {
  v: 1;
  ids: string[];
}

/**
 * A person's request to create a group project on another computer (#3547).
 * The scope names the asking computer's project: the host finds its own
 * project explicitly linked to it. Exclusions are addresses relative to the
 * asking computer. The request id is saved before sending and reused by every
 * retry, so the host answers it once.
 */
export type RemoteCreateAuthor = { kind: 'person' } | { kind: 'agent'; address: string };
export interface RemoteCreateRequest {
  /** Absent means an older sender and retains the host approval. */
  author?: RemoteCreateAuthor;
  v: 1;
  requestId: string;
  name: string;
  scope: { level: 'app' } | { level: 'project'; projectId: string };
  membership: { autoJoin: boolean; includeLinkedComputers: boolean; excluded: string[] };
}

/** Why a create was not made. `declined` and `expired` are the host person's answer or its absence. */
export type RemoteCreateRefusal = 'refused' | 'declined' | 'expired' | 'busy';

export type RemoteCreateAnswer =
  | { v: 1; requestId: string; status: 'created'; groupProjectId: string }
  | { v: 1; requestId: string; status: 'waiting'; expiresAt: string }
  /** `maybeCreated`: the host may have made it and can't confirm yet (#5094). Older readers drop it. */
  | { v: 1; requestId: string; status: RemoteCreateRefusal; reason: string; maybeCreated?: true };

/** `memberTools`, `defaultTools`: the versions of per-tool changes this host takes; absent on an older one. */
export interface RemoteCreateCapabilities { v: 1; remoteCreate: number; memberTools?: number; defaultTools?: number }
/**
 * What a host that agreed to the `group-remote-create-v1` control feature takes (#5526).
 * Literal and frozen, never the current version constants: when one of those goes up,
 * this no longer satisfies it and that host is asked over HTTP again.
 */
export const GROUP_REMOTE_CREATE_V1_CAPABILITIES: Readonly<RemoteCreateCapabilities> = { v: 1, remoteCreate: 1, memberTools: 2, defaultTools: 1 };
/** 2: also takes `held`. A host that would drop it is treated as older. */
export const GROUP_PROJECT_MEMBER_TOOLS_VERSION = 2;
export const GROUP_PROJECT_DEFAULT_TOOLS_VERSION = 1;

// ── Validation (everything here crossed a machine boundary) ────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_WRITES = 100;

export class GroupProjectNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GroupProjectNetworkError';
  }
}

function fail(what: string): never {
  throw new GroupProjectNetworkError(`Invalid group project network ${what}.`);
}

export function readSyncRequest(raw: unknown): SyncRequest {
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.known)) fail('sync request');
  const known: Record<string, number> = {};
  for (const [id, seq] of Object.entries(raw.known)) {
    if (!SAFE_ID.test(id) || !Number.isSafeInteger(seq) || (seq as number) < 0) fail('sync request');
    known[id] = seq as number;
  }
  return { v: 1, known };
}

function readMessage(m: unknown): BulletinMessage {
  if (!isRecord(m) || !isValidPostId(m.id) || !isString(m.sender) || !isString(m.topic) || !isString(m.body) || !isString(m.timestamp)
    || (m.seq !== undefined && !Number.isSafeInteger(m.seq))) fail('message');
  // Only authenticated host snapshots carry provenance; readOp never accepts it from a writer.
  return { id: m.id, ...(typeof m.housekeeping === 'boolean' && { housekeeping: m.housekeeping }), ...(m.urgent === true && { urgent: true }), ...(typeof m.senderAddress === 'string' && { senderAddress: m.senderAddress }), sender: m.sender, topic: m.topic, body: m.body, timestamp: m.timestamp, ...(m.seq !== undefined && { seq: m.seq as number }) };
}

function readSnapshot(raw: unknown, host: string): ReplicaSnapshot {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.seq) || !isRecord(raw.record) || !isRecord(raw.membership) || !isRecord(raw.board)) fail('snapshot');
  let boardIncarnation: string | undefined;
  if (raw.boardIncarnation !== undefined) {
    if (!isValidBoardIncarnation(raw.boardIncarnation)) fail('snapshot boardIncarnation');
    boardIncarnation = raw.boardIncarnation;
  }
  const record = raw.record as unknown as GroupProject;
  if (!isString(record.id) || !SAFE_ID.test(record.id) || !isString(record.name) || !isRecord(record.metadata)
    || !isRecord(record.scope) || record.scope.reach !== 'network') fail('snapshot record');
  // A computer speaks only for what it hosts.
  if (!isRecord(record.host) || record.host.machine !== host) fail('snapshot host');
  const board = raw.board;
  if (!Array.isArray(board.messages) || !isRecord(board.ids) || !Array.isArray(board.protectedTopics) || !isRecord(board.inboxOwners)) fail('snapshot board');
  const ids: Record<string, string[]> = {};
  for (const [topic, list] of Object.entries(board.ids)) {
    if (!Array.isArray(list) || !list.every(isString)) fail('snapshot board');
    ids[topic] = list as string[];
  }
  const inboxOwners: Record<string, string> = {};
  for (const [channel, owner] of Object.entries(board.inboxOwners)) {
    if (!isString(owner)) fail('snapshot board');
    inboxOwners[channel] = owner;
  }
  return {
    record: { ...record, host: { machine: host } },
    seq: raw.seq as number,
    ...(boardIncarnation !== undefined && { boardIncarnation }),
    membership: raw.membership as unknown as GroupProjectMembership,
    board: {
      messages: board.messages.map(readMessage),
      ids,
      protectedTopics: board.protectedTopics.filter(isString),
      inboxOwners,
    },
  };
}

/** `host` is the authenticated computer that answered. */
export function readSyncResponse(raw: unknown, host: string): SyncResponse {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.projects) || !Array.isArray(raw.unchanged) || !Array.isArray(raw.tombstones)) fail('sync response');
  return {
    v: 1,
    projects: raw.projects.map((p) => readSnapshot(p, host)),
    unchanged: raw.unchanged.filter((id): id is string => isString(id) && SAFE_ID.test(id)),
    tombstones: raw.tombstones.flatMap((t): GroupProjectTombstone[] => {
      if (!isRecord(t) || !isString(t.groupProjectId) || !SAFE_ID.test(t.groupProjectId) || !Number.isSafeInteger(t.seq) || !isString(t.deletedAt)) return [];
      // Only the host's own deletes count.
      return [{ groupProjectId: t.groupProjectId, host: { machine: host }, seq: t.seq as number, deletedAt: t.deletedAt, state: t.state === 'deleting' ? 'deleting' : 'deleted' }];
    }),
  };
}

/** Membership fields a patch may set; anything else is refused. */
const PATCH_FIELDS = new Set(['autoJoin', 'autoJoinOffer', 'subscriptions', 'disabledTools', 'scopeMembersRecorded']);
const MEMBER_KINDS = new Set(['durable', 'helper', 'quick']);

function readEntry(raw: unknown, dated: 'addedAt' | 'excludedAt'): Record<string, unknown> & { address: string } {
  if (!isRecord(raw) || !isString(raw.address) || !raw.address || !isString(raw[dated])) fail('membership patch');
  if (dated === 'addedAt' && !MEMBER_KINDS.has(raw.kind as string)) fail('membership patch');
  return raw as Record<string, unknown> & { address: string };
}

function readPatch(raw: unknown): MembershipPatch {
  if (!isRecord(raw) || !Array.isArray(raw.addExplicit) || !Array.isArray(raw.removeExplicit) || !Array.isArray(raw.addExcluded)
    || !Array.isArray(raw.removeExcluded) || !isRecord(raw.set)) fail('membership patch');
  if (!raw.removeExplicit.every(isString) || !raw.removeExcluded.every(isString)) fail('membership patch');
  for (const [key, value] of Object.entries(raw.set)) {
    if (!PATCH_FIELDS.has(key)) fail('membership patch');
    if (key === 'autoJoin' && typeof value !== 'boolean') fail('membership patch');
    if ((key === 'subscriptions' || key === 'disabledTools') && value !== null && !isRecord(value)) fail('membership patch');
  }
  return {
    addExplicit: raw.addExplicit.map((e) => readEntry(e, 'addedAt')) as MembershipPatch['addExplicit'],
    removeExplicit: raw.removeExplicit as string[],
    addExcluded: raw.addExcluded.map((e) => readEntry(e, 'excludedAt')) as MembershipPatch['addExcluded'],
    removeExcluded: raw.removeExcluded as string[],
    set: raw.set,
    ...(raw.memberTools !== undefined && { memberTools: readMemberTools(raw.memberTools) }),
  };
}

const MAX_HELD_TOOLS = 100;

function readMemberTools(raw: unknown): Record<string, MemberSwitchChange> {
  if (!isRecord(raw)) fail('membership patch');
  return Object.fromEntries(Object.entries(raw).map(([address, change]) => {
    if (!address) fail('membership patch');
    const read: MemberSwitchChange = readToolChange(change, 'membership patch');
    const held = (change as Record<string, unknown>).held;
    if (held !== undefined) {
      if (!Array.isArray(held) || held.length > MAX_HELD_TOOLS || !held.every(isString)) fail('membership patch');
      read.held = [...new Set(knownGroupProjectTools(held as string[]))];
    }
    return [address, read];
  }));
}

function readToolChange(change: unknown, what: string): MemberToolChange {
  if (!isRecord(change) || !Array.isArray(change.off) || !Array.isArray(change.on)
    || !change.off.every(isString) || !change.on.every(isString)) fail(what);
  return { off: change.off as string[], on: change.on as string[] };
}

function readOp(raw: unknown): WriteOp {
  if (!isRecord(raw) || !isString(raw.op)) fail('write');
  switch (raw.op) {
    case 'post':
      // Allowlist authored fields: ignore housekeeping even if a remote caller supplies it.
      if (!isString(raw.sender) || !isString(raw.topic) || !isString(raw.body)) fail('write');
      if (raw.urgent !== undefined && typeof raw.urgent !== 'boolean') fail('write');
      return { op: 'post', sender: raw.sender, topic: raw.topic, body: raw.body, ...(raw.urgent === true && { urgent: true }) };
    case 'deleteMessage':
      if (!isString(raw.topic) || !isString(raw.messageId)) fail('write');
      return { op: 'deleteMessage', topic: raw.topic, messageId: raw.messageId };
    case 'deleteTopic':
      if (!isString(raw.topic)) fail('write');
      return { op: 'deleteTopic', topic: raw.topic };
    case 'setTopicProtected':
      if (!isString(raw.topic) || typeof raw.isProtected !== 'boolean') fail('write');
      return { op: 'setTopicProtected', topic: raw.topic, isProtected: raw.isProtected };
    case 'update': {
      const f = raw.fields;
      if (!isRecord(f) || (f.name !== undefined && !isString(f.name)) || (f.description !== undefined && !isString(f.description))
        || (f.instructions !== undefined && !isString(f.instructions)) || (f.metadata !== undefined && !isRecord(f.metadata))) fail('write');
      // `defaultToolsOn` is for callers on the host's own computer; a copy sends `defaultTools`.
      const { defaultToolsOn: _local, ...sent } = f;
      return { op: 'update', fields: { ...sent, ...(f.defaultTools !== undefined && { defaultTools: readToolChange(f.defaultTools, 'write') }) } as GroupProjectUpdateFields };
    }
    case 'membership':
      return { op: 'membership', patch: readPatch(raw.patch) };
    case 'ensureChannels':
      return { op: 'ensureChannels' };
    case 'ensureInbox':
      if (!isString(raw.agentName) || !isString(raw.address)) fail('write');
      return { op: 'ensureInbox', agentName: raw.agentName, address: raw.address };
    default:
      fail('write');
  }
}

export function readWriteRequest(raw: unknown): WriteRequest {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.writes) || raw.writes.length > MAX_WRITES) fail('write request');
  return {
    v: 1,
    writes: raw.writes.map((w): QueuedWrite => {
      if (!isRecord(w) || !isString(w.id) || !isString(w.groupProjectId) || !SAFE_ID.test(w.groupProjectId) || !isString(w.queuedAt)
        || !isRecord(w.author) || !isString(w.author.label) || (w.author.agentId !== undefined && !isString(w.author.agentId))) fail('write request');
      return {
        id: w.id, groupProjectId: w.groupProjectId, queuedAt: w.queuedAt,
        author: { label: w.author.label, ...(w.author.agentId !== undefined && { agentId: w.author.agentId as string }) },
        write: readOp(w.write),
      };
    }),
  };
}

export function readWriteResponse(raw: unknown): WriteResponse {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.results)) fail('write response');
  return {
    v: 1,
    results: raw.results.map((r): WriteResult => {
      if (!isRecord(r) || !isString(r.id)) fail('write response');
      if (r.status === 'applied' && Number.isSafeInteger(r.seq)) return { id: r.id, status: 'applied', seq: r.seq as number, ...(r.result !== undefined && { result: r.result }) };
      if (r.status === 'needs_approval' && isString(r.requestId) && isString(r.expiresAt)) return { id: r.id, status: 'needs_approval', requestId: r.requestId, expiresAt: r.expiresAt };
      if (r.status === 'refused' && isString(r.reason)) return { id: r.id, status: 'refused', reason: shownReason(r.reason) };
      fail('write response');
    }),
  };
}

export function readChangedNotice(raw: unknown): ChangedNotice {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.ids)) fail('changed notice');
  return { v: 1, ids: raw.ids.filter((id): id is string => isString(id) && SAFE_ID.test(id)).slice(0, 1000) };
}

/** The patch that turns `from` into `to`, field by field. */
export function membershipPatch(from: GroupProjectMembership, to: GroupProjectMembership): MembershipPatch {
  const key = (e: { address: string }) => e.address;
  const fromExplicit = new Map(from.explicit.map((e) => [key(e), JSON.stringify(e)]));
  const toExplicit = new Map(to.explicit.map((e) => [key(e), JSON.stringify(e)]));
  const fromExcluded = new Map(from.excluded.map((e) => [key(e), JSON.stringify(e)]));
  const toExcluded = new Map(to.excluded.map((e) => [key(e), JSON.stringify(e)]));
  const set: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (k === 'version' || k === 'explicit' || k === 'excluded') continue;
    if (JSON.stringify(from[k]) !== JSON.stringify(to[k])) set[k] = to[k] === undefined ? null : to[k];
  }
  return {
    addExplicit: to.explicit.filter((e) => fromExplicit.get(key(e)) !== JSON.stringify(e)),
    removeExplicit: from.explicit.filter((e) => !toExplicit.has(key(e)) || toExplicit.get(key(e)) !== JSON.stringify(e)).map(key),
    addExcluded: to.excluded.filter((e) => fromExcluded.get(key(e)) !== JSON.stringify(e)),
    removeExcluded: from.excluded.filter((e) => !toExcluded.has(key(e)) || toExcluded.get(key(e)) !== JSON.stringify(e)).map(key),
    set,
  };
}

export function isEmptyPatch(patch: MembershipPatch): boolean {
  return patch.addExplicit.length === 0 && patch.removeExplicit.length === 0 && patch.addExcluded.length === 0
    && patch.removeExcluded.length === 0 && Object.keys(patch.set).length === 0 && Object.keys(patch.memberTools ?? {}).length === 0;
}

/**
 * Apply a patch onto the host's current membership. Removals first, so a changed
 * entry is replaced. `defaultTools`: what is off for a member with no list.
 */
export function applyMembershipPatch(current: GroupProjectMembership, patch: MembershipPatch, defaultTools: readonly string[] = []): GroupProjectMembership {
  const removeExplicit = new Set(patch.removeExplicit);
  const removeExcluded = new Set(patch.removeExcluded);
  const explicit = current.explicit.filter((e) => !removeExplicit.has(e.address));
  const excluded = current.excluded.filter((e) => !removeExcluded.has(e.address));
  for (const e of patch.addExplicit) if (!explicit.some((x) => x.address === e.address)) explicit.push(e);
  for (const e of patch.addExcluded) if (!excluded.some((x) => x.address === e.address)) excluded.push(e);
  const next: GroupProjectMembership = { ...current, explicit, excluded };
  for (const [k, v] of Object.entries(patch.set)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  for (const [address, change] of Object.entries(patch.memberTools ?? {})) {
    next.disabledTools = { ...next.disabledTools, [address]: applyMemberToolChange(next.disabledTools?.[address] ?? defaultTools, change) };
  }
  return next;
}

/**
 * A queued membership patch made before per-member entries were keyed by
 * host-relative address (#3516): its per-address maps name this computer's
 * agents by bare id, which the host reads as its own agents and drops. Rekey
 * the entries that are known to be this computer's agents (`isOwn`) to
 * `id@<self>`. A bare id the copy's record holds is the host's agent and stays.
 * Any other bare id can't be attributed: it is taken out and returned, so the
 * change is refused visibly instead of being dropped as applied.
 */
export function qualifyQueuedPatch(
  patch: MembershipPatch, self: string, current: GroupProjectMembership, isOwn: (agentId: string) => boolean,
): { patch: MembershipPatch; unattributed: string[] } {
  const set: Record<string, unknown> = { ...patch.set };
  const unattributed: string[] = [];
  const rekey = <T>(value: Record<string, T>, held: object): Record<string, T> => {
    const next: Record<string, T> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key.includes('@')) next[key] = entry;
      else if (isOwn(key)) next[`${key}@${self}`] = entry;
      else if (key in held) next[key] = entry;
      else unattributed.push(key);
    }
    return next;
  };
  for (const field of ['subscriptions', 'disabledTools'] as const) {
    const value = patch.set[field];
    if (isRecord(value)) set[field] = rekey(value, current[field] ?? {});
  }
  const memberTools = patch.memberTools && rekey(patch.memberTools, current.disabledTools ?? {});
  return { patch: { ...patch, set, ...(memberTools && { memberTools }) }, unattributed: [...new Set(unattributed)] };
}

const MAX_EXCLUDED = 500;

export function readRemoteCreateRequest(raw: unknown): RemoteCreateRequest {
  if (!isRecord(raw) || raw.v !== 1 || !isString(raw.requestId) || !SAFE_ID.test(raw.requestId) || !isString(raw.name)
    || !isRecord(raw.scope) || !isRecord(raw.membership)) fail('create request');
  const name = raw.name.trim();
  if (!name || name.length > GROUP_PROJECT_NAME_MAX) fail('create request name');
  let author: RemoteCreateAuthor | undefined;
  if (raw.author !== undefined) {
    if (!isRecord(raw.author)) fail('create request author');
    if (raw.author.kind === 'person' && Object.keys(raw.author).length === 1) author = { kind: 'person' };
    else if (raw.author.kind === 'agent' && isString(raw.author.address) && raw.author.address.length <= 500 && Object.keys(raw.author).length === 2) author = { kind: 'agent', address: raw.author.address };
    else fail('create request author');
  }
  const scope = raw.scope;
  let readScope: RemoteCreateRequest['scope'];
  if (scope.level === 'app') readScope = { level: 'app' };
  else if (scope.level === 'project' && isString(scope.projectId) && SAFE_ID.test(scope.projectId)) readScope = { level: 'project', projectId: scope.projectId };
  else fail('create request scope');
  const m = raw.membership;
  if (typeof m.autoJoin !== 'boolean' || typeof m.includeLinkedComputers !== 'boolean' || !Array.isArray(m.excluded)
    || m.excluded.length > MAX_EXCLUDED || !m.excluded.every((a) => isString(a) && a.trim() && a.length <= 300)) fail('create request membership');
  return {
    v: 1, requestId: raw.requestId, name, scope: readScope, ...(author && { author }),
    membership: { autoJoin: m.autoJoin, includeLinkedComputers: m.includeLinkedComputers, excluded: [...new Set(m.excluded as string[])] },
  };
}

export function readRemoteCreateAnswer(raw: unknown, requestId: string): RemoteCreateAnswer {
  if (!isRecord(raw) || raw.v !== 1 || raw.requestId !== requestId) fail('create answer');
  if (raw.status === 'created' && isString(raw.groupProjectId) && SAFE_ID.test(raw.groupProjectId)) return { v: 1, requestId, status: 'created', groupProjectId: raw.groupProjectId };
  if (raw.status === 'waiting' && isString(raw.expiresAt) && Number.isFinite(Date.parse(raw.expiresAt))) return { v: 1, requestId, status: 'waiting', expiresAt: raw.expiresAt };
  if ((raw.status === 'refused' || raw.status === 'declined' || raw.status === 'expired' || raw.status === 'busy') && isString(raw.reason)) {
    return { v: 1, requestId, status: raw.status, reason: raw.reason.slice(0, 1000), ...(raw.maybeCreated === true ? { maybeCreated: true as const } : {}) };
  }
  fail('create answer');
}

/** Whether a host's capability answer says it takes remote create. */
export function supportsMemberTools(raw: unknown): boolean {
  return isRecord(raw) && raw.v === 1 && Number.isSafeInteger(raw.memberTools) && (raw.memberTools as number) >= GROUP_PROJECT_MEMBER_TOOLS_VERSION;
}

export function supportsDefaultTools(raw: unknown): boolean {
  return isRecord(raw) && raw.v === 1 && Number.isSafeInteger(raw.defaultTools) && (raw.defaultTools as number) >= GROUP_PROJECT_DEFAULT_TOOLS_VERSION;
}

export function supportsRemoteCreate(raw: unknown): boolean {
  return isRecord(raw) && raw.v === 1 && Number.isSafeInteger(raw.remoteCreate) && (raw.remoteCreate as number) >= GROUP_PROJECT_REMOTE_CREATE_VERSION;
}
