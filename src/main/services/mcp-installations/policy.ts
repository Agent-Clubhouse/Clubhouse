import type {
  InstallationOwner, InstallationSelection, InstallationTarget,
} from '../../../shared/mcp-installation';

export const INSTALLATION_ROUTES_ENABLED = false;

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

/** Some inventories collapse punctuation and ignore case. */
export function aliasKey(alias: string): string {
  if (!alias.trim() || alias !== alias.trim()) throw new InstallationError('alias');
  return alias.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

export function resolveAssignment(target: InstallationTarget, owners: readonly OwnerSnapshot[]): AssignedPart {
  const matches = owners.filter(owner => sameOwner(target, owner));
  if (matches.length !== 1 || matches[0].kind !== 'durable'
    || ![target.hostInstance, target.projectRegistration, target.agentIncarnation].every(id => id.trim())) {
    throw new InstallationError('owner');
  }
  const { parts, otherAliases } = matches[0];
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

  const aliases = new Set<string>();
  for (const alias of [...otherAliases, ...parts.map(part => part.alias)]) {
    const key = aliasKey(alias);
    if (aliases.has(key)) throw new InstallationError('alias');
    aliases.add(key);
  }
  return assigned;
}

/** Independent host evidence is required even after local records have been removed. */
export function requireOptIn(evidence: OptInEvidence, readerVersion: number): number {
  if (evidence?.kind !== 'opted-in' || !Number.isSafeInteger(evidence.policyEpoch) || evidence.policyEpoch < 1) {
    throw new InstallationError('opt-in');
  }
  if (!Number.isSafeInteger(evidence.minimumReader) || evidence.minimumReader < 1
    || !Number.isSafeInteger(readerVersion) || readerVersion < evidence.minimumReader) {
    throw new InstallationError('reader');
  }
  return evidence.policyEpoch;
}

/** Project explicitly so that even a richer source object cannot transfer local fields. */
export function selectionForCopy(source: InstallationSelection): InstallationSelection {
  const mcps = [...source.mcps];
  if (mcps.some(id => typeof id !== 'string' || !id.trim()) || new Set(mcps).size !== mcps.length) {
    throw new InstallationError('assignment');
  }
  return Object.freeze({ mcps: Object.freeze(mcps) });
}
