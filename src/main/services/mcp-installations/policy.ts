import type {
  InstallationOwner, InstallationSelection, InstallationTarget,
} from '../../../shared/mcp-installation';

/** Installation route policy by launch mechanism. Unlisted routes are unsupported. */
export const INSTALLATION_ROUTES = Object.freeze({
  'Terminal / PTY with project file discovery': 'DISABLED',
  'Terminal / PTY with local configuration overlays': 'DISABLED',
  'Terminal / PTY with additional configuration': 'DISABLED',
  'Terminal / PTY with workspace merge': 'DISABLED',
  'Terminal wrapper or direct command line': 'DISABLED',
  'Headless prompt, automatic run or single command': 'DISABLED',
  'Quick or temporary session in any mode': 'Unsupported',
  'Fresh chat through an in-process SDK': 'DISABLED',
  'Fresh chat through a serialized stream': 'DISABLED',
  'Fresh chat through a thread or shared runtime': 'DISABLED',
  'Fresh chat through an SDK server map': 'DISABLED',
  'Fresh chat through a conversation protocol': 'DISABLED',
  'Cold resume or explicit reopen in any mode': 'DISABLED',
  'Warm resume, load or continue in any mode': 'DISABLED',
  'Implicit resume, fork, replay or fallback to a new session': 'DISABLED',
  'Restart, provider change or mode switch': 'DISABLED',
  'Direct server, shared daemon or built-in bridge fallback': 'Unsupported',
});

export type OptInEvidence =
  | { readonly kind: 'opted-in'; readonly minimumReader: number; readonly policyEpoch: number }
  | { readonly kind: 'never' | 'missing' | 'corrupt' | 'rolled-back' };

export interface AssignedPart {
  readonly partId: string;
  /** Monotonic per target. Advance only on confirmed reattachment or reconciliation. */
  readonly lifecycleEpoch: number;
  readonly revision: number;
  readonly alias: string;
}

/** Supply the complete inventory before merging by alias, including non-installation entries. */
export interface OwnerSnapshot extends InstallationOwner {
  readonly kind: 'durable' | 'quick';
  readonly parts: readonly AssignedPart[];
  readonly otherAliases: readonly string[];
}

export class InstallationError extends Error {
  constructor(readonly code:
    | 'owner' | 'assignment' | 'alias' | 'opt-in' | 'reader' | 'conflict' | 'settings' | 'id-collision',
  ) {
    super(code);
  }
}

export function sameOwner(a: InstallationOwner, b: InstallationOwner): boolean {
  return a.hostInstance === b.hostInstance && a.projectRegistration === b.projectRegistration
    && a.agentIncarnation === b.agentIncarnation;
}

/** Tool inventories can collapse punctuation and ignore case. Include the delimiter in the prefix. */
function toolPrefix(alias: string): string {
  if (!alias.trim() || alias !== alias.trim()) throw new InstallationError('alias');
  return `mcp__${alias.replace(/[^A-Za-z0-9_-]/g, '_').toLowerCase()}__`;
}

export function resolveAssignment(
  target: InstallationTarget,
  owners: readonly OwnerSnapshot[],
  pinned: readonly Pick<AssignedPart, 'partId' | 'alias'>[],
): AssignedPart {
  const matches = owners.filter(owner => sameOwner(target, owner));
  if (matches.length !== 1 || matches[0].kind !== 'durable'
    || ![target.hostInstance, target.projectRegistration, target.agentIncarnation].every(id => id.trim())) {
    throw new InstallationError('owner');
  }
  const parts = Array.from(matches[0].parts, ({ partId, alias, revision, lifecycleEpoch }) =>
    ({ partId, alias, revision, lifecycleEpoch }));
  const otherAliases = [...matches[0].otherAliases];
  const ids = new Set<string>();
  for (const part of parts) {
    if (!part.partId.trim() || ids.has(part.partId) || !Number.isSafeInteger(part.revision) || part.revision < 1
      || !Number.isSafeInteger(part.lifecycleEpoch) || part.lifecycleEpoch < 1) {
      throw new InstallationError('assignment');
    }
    ids.add(part.partId);
  }
  const assigned = parts.find(part => part.partId === target.partId);
  if (!assigned) throw new InstallationError('assignment');

  // Count the same part's unchanged alias only once. A drifted pin still competes
  // with every entry, including aliases outside the catalog.
  const current = new Map(parts.map(part => [part.partId, part.alias]));
  const aliases = [...otherAliases, ...current.values()];
  for (const pin of pinned) {
    if (current.get(pin.partId) !== pin.alias) aliases.push(pin.alias);
  }
  // Sorting puts a shorter prefix immediately before its first extension.
  const prefixes = aliases.map(toolPrefix).sort();
  for (let i = 1; i < prefixes.length; i++) {
    if (prefixes[i].startsWith(prefixes[i - 1])) throw new InstallationError('alias');
  }
  return assigned;
}

/** Independent host evidence is required even after local records have been removed. */
export function requireOptIn(evidence: OptInEvidence, readerVersion: number): number {
  if (evidence?.kind !== 'opted-in') throw new InstallationError('opt-in');
  const { policyEpoch, minimumReader } = evidence;
  if (!Number.isSafeInteger(policyEpoch) || policyEpoch < 1) throw new InstallationError('opt-in');
  if (!Number.isSafeInteger(minimumReader) || minimumReader < 1
    || !Number.isSafeInteger(readerVersion) || readerVersion < minimumReader) {
    throw new InstallationError('reader');
  }
  return policyEpoch;
}

/** Project explicitly so that even a richer source object cannot transfer local fields. */
export function selectionForCopy(source: InstallationSelection): InstallationSelection {
  const mcps = [...source.mcps];
  if (mcps.some(id => typeof id !== 'string' || !id.trim()) || new Set(mcps).size !== mcps.length) {
    throw new InstallationError('assignment');
  }
  return Object.freeze({ mcps: Object.freeze(mcps) });
}
