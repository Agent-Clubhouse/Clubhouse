/**
 * The per-group-project membership file (#3356): `<id>/membership.json`.
 * Persistence only; the host serializes and sequences writes, and #3357's
 * policy decides what goes in it. Unknown fields are kept.
 */
import { knownGroupProjectTools } from '../../shared/group-project-permissions';
import type { GroupProjectMembership } from '../../shared/group-project-types';
import { canonicalMemberAddress } from '../../shared/group-project-members';
import { membershipPath } from './group-project-paths';
import { readJsonFile, whileCurrent, writeJsonFile } from './group-project-json-file';
import { currentGroupWriteScope, groupWritePrecondition } from './group-project-write-authority';

// Synchronous identity/revision fence for a reviewed scope change, including a
// change away and back to the same contents. Not an admission or replay ledger.
const revisions = new Map<string, number>();
export const membershipRevisionWitness = (id: string): number => revisions.get(id) ?? 0;

export function emptyMembership(): GroupProjectMembership {
  return { version: 1, autoJoin: false, explicit: [], excluded: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Refuses a malformed record, and duplicate addresses, rather than guessing. */
export function validateMembership(value: unknown, hostMachine: string | null = null): GroupProjectMembership {
  if (!isRecord(value) || value.version !== 1 || typeof value.autoJoin !== 'boolean'
    || !Array.isArray(value.explicit) || !Array.isArray(value.excluded)) {
    throw new Error('Group project membership is not a valid version 1 record.');
  }
  if (value.membershipPolicy !== undefined && value.membershipPolicy !== 'project-3546'
    || value.includeLinkedComputers !== undefined && typeof value.includeLinkedComputers !== 'boolean') throw new Error('Invalid automatic membership policy.');
  const unique = (list: unknown[], label: string, dated: string): Array<Record<string, unknown> & { address: string }> => {
    const seen = new Set<string>();
    return list.map((entry) => {
      if (!isRecord(entry) || typeof entry.address !== 'string' || !entry.address.trim() || typeof entry[dated] !== 'string') {
        throw new Error(`Group project membership has an invalid ${label} entry.`);
      }
      const address = canonicalMemberAddress(entry.address, hostMachine);
      if (seen.has(address)) throw new Error(`Group project membership lists ${address} twice in ${label}.`);
      seen.add(address);
      return { ...entry, address };
    });
  };
  const explicit = unique(value.explicit, 'explicit', 'addedAt');
  for (const entry of explicit) {
    if (entry.kind !== 'durable' && entry.kind !== 'helper' && entry.kind !== 'quick') {
      throw new Error('Group project membership has an explicit entry with an unknown kind.');
    }
  }
  // Retired/unknown switches are harmless legacy settings, not a corrupt record.
  const disabledTools = isRecord(value.disabledTools)
    ? Object.fromEntries(Object.entries(value.disabledTools).map(([member, tools]) => [
      member, knownGroupProjectTools(Array.isArray(tools) ? tools.filter((tool): tool is string => typeof tool === 'string') : []),
    ])) : undefined;
  return {
    ...value,
    ...(disabledTools ? { disabledTools } : {}),
    version: 1,
    autoJoin: value.autoJoin,
    explicit: explicit as GroupProjectMembership['explicit'],
    excluded: unique(value.excluded, 'excluded', 'excludedAt') as GroupProjectMembership['excluded'],
  };
}

export function readMembershipFile(id: string, hostMachine: string | null): Promise<GroupProjectMembership> {
  return readJsonFile(membershipPath(id), emptyMembership, (value) => validateMembership(value, hostMachine));
}

/**
 * `current`: the write stands only while it is true, checked again right before the file is replaced;
 * otherwise nothing is written and the saved file stays as it was.
 */
export async function writeMembershipFile(id: string, membership: GroupProjectMembership, current?: () => boolean): Promise<void> {
  const precondition = whileCurrent(current, groupWritePrecondition(id, 'membership'));
  if (precondition) await writeJsonFile(membershipPath(id), membership, { precondition });
  else await writeJsonFile(membershipPath(id), membership);
  revisions.set(id, membershipRevisionWitness(id) + 1);
  currentGroupWriteScope(id)?.membershipChanged?.(membership);
}
