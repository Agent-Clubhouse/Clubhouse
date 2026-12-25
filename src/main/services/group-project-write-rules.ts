/**
 * Rules about one write to a group project, on either side of it: who it speaks for, which switch or grant it comes
 * under, what it does to members' tools, and which writes have to wait for each other. Nothing here reads or saves.
 */
import { createHash } from 'crypto';
import { parseAgentAddress } from '../../shared/agent-address';
import { canonicalMemberAddress } from '../../shared/group-project-members';
import {
  applyMemberToolChange,
  changesDefaultTools,
  removesDefaultTools,
  savedDefaultToolsOff,
  type GroupProjectUpdateFields,
  type MemberSwitchChange,
  type MembershipPatch,
  type QueuedWrite,
  type WriteAuthor,
  type WriteOp,
} from '../../shared/group-project-network';
import { GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION, knownGroupProjectTools } from '../../shared/group-project-permissions';
import { GROUP_KEPT_OFF_HERE_MESSAGE, type GroupProjectMembership } from '../../shared/group-project-types';
import { GroupProjectHostError } from './group-project-host-error';

/** The grant a remote agent's write needs (#3360's actions). */
export type RemoteWriteAction = 'group_project.post' | 'group_project.lead' | 'group_project.admin';

export const REMOTE_ACTION: Record<WriteOp['op'], RemoteWriteAction> = {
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
export function writeToolSwitch(write: WriteOp): string | null | undefined {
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
export function ownToolList(membership: GroupProjectMembership, address: string, hostMachine: string | null): string[] | undefined {
  const lists = Object.entries(membership.disabledTools ?? {}).filter(([key]) => canonicalMemberAddress(key, hostMachine) === address);
  return lists.length > 0 ? lists.flatMap(([, tools]) => tools) : undefined;
}

export function ownDisabledTools(membership: GroupProjectMembership, address: string, hostMachine: string | null): string[] {
  return ownToolList(membership, address, hostMachine) ?? [];
}

export const turnedOffMessage = (tool: string): string => `${tool} is turned off for this member on this group project.`;

export const DEFAULTS_BACK_ON = 'This would turn default tools back on that are off on this group project. Change those switches from an up to date Clubhouse.';

/** The record fields to save on the host: per-tool default changes merged into the defaults it has. */
export function mergedDefaults(metadata: Record<string, unknown> | undefined, fields: GroupProjectUpdateFields): Omit<GroupProjectUpdateFields, 'defaultTools'> {
  const { defaultTools, ...rest } = fields;
  if (!defaultTools) {
    // A whole list names nothing it turns on, so it is taken only if it turns nothing on.
    if (changesDefaultTools(rest) && removesDefaultTools(metadata, rest)) throw new GroupProjectHostError('refused', DEFAULTS_BACK_ON);
    return rest;
  }
  const tools = knownGroupProjectTools(applyMemberToolChange(savedDefaultToolsOff(metadata), defaultTools));
  return { ...rest, metadata: { ...rest.metadata, defaultDisabledTools: tools, defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION } };
}

/** The person, on any of their computers: an author with no agent, labelled as the user. */
export const isPersonAuthor = (author: WriteAuthor): boolean => author.agentId === undefined && author.label === 'user';

/** Membership fields kept per member address; a computer may set only its own agents' entries. */
const PER_ADDRESS_FIELDS = new Set(['subscriptions', 'disabledTools']);

/** A computer's own housekeeping changes only its own agents' membership entries. */
export function patchForMachine(patch: MembershipPatch, machine: string, current: GroupProjectMembership): MembershipPatch {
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

/** What a write does to members' switches: nothing, per-member changes, or an older whole map. */
export function switchChanges(write: WriteOp): Array<[string, MemberSwitchChange | { list: string[] }]> {
  if (write.op !== 'membership') return [];
  const whole = write.patch.set.disabledTools as Record<string, unknown> | null | undefined;
  return [
    ...Object.entries(write.patch.memberTools ?? {}),
    ...Object.entries(whole ?? {}).flatMap(([address, list]): Array<[string, { list: string[] }]> => (Array.isArray(list) ? [[address, { list: list.filter((tool): tool is string => typeof tool === 'string') }]] : [])),
  ];
}

/** What a change leaves off: what it turns off, and what the member already had off there. */
export const turnedOff = (change: MemberSwitchChange | { list: string[] }): string[] => ('list' in change ? change.list : [...change.off, ...change.held ?? []]);

export const changesSwitches = (write: WriteOp): boolean => write.op === 'membership' && (write.patch.memberTools !== undefined || write.patch.set.disabledTools !== undefined);

/** A refusal's reason, saying what stays off here when the change turned tools off. */
export const refusalReason = (write: WriteOp, reason: string): string => (
  !reason.includes(GROUP_KEPT_OFF_HERE_MESSAGE) && switchChanges(write).some(([, change]) => ('list' in change ? change.list : change.off).length > 0) ? `${reason} ${GROUP_KEPT_OFF_HERE_MESSAGE}` : reason);

/** The same write always makes the same message, so a replay after a crash finds it. */
export const forwardedMessageId = (machine: string | null, item: QueuedWrite): string =>
  `msg_${Date.parse(item.queuedAt) || 0}_${createHash('sha256').update(`${machine}\u0000${item.id}`).digest('hex').slice(0, 12)}`;

/** An unanswered caller holds only its own writes in this group, never the entire host. */
export const writeLane = (item: QueuedWrite): string => JSON.stringify([item.groupProjectId, item.author.agentId ?? `person:${item.author.label}`]);

/**
 * How many of these go in one request: a change that sends a tool as off waits
 * for the answer to an earlier one that turns it on.
 */
export function sentTogether(items: readonly QueuedWrite[]): number {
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

export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A scope/cache omission is not a departure. Explicit removals and exclusions are. */
export function confirmedDepartures(before: GroupProjectMembership, after: GroupProjectMembership): string[] {
  const remaining = new Set(after.explicit.map((m) => m.address));
  const excluded = new Set(before.excluded.map((m) => m.address));
  const scopeOnly = new Set(after.excluded.filter((m) => m.reason === 'scope').map((m) => m.address));
  return [...new Set([
    ...before.explicit.filter((m) => !m.autoProject && !remaining.has(m.address) && !scopeOnly.has(m.address)).map((m) => m.address),
    ...after.excluded.filter((m) => !excluded.has(m.address) && m.reason !== 'scope').map((m) => m.address),
  ])];
}
