import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { InstallationDenial, InstallationId, InstallationRef, InstallationVersion } from '../../../shared/mcp-installation';

export interface VaultVersion extends InstallationVersion {
  readonly vaultVersion: number;
  readonly family: InstallationRef<'family'> | null;
}

/** Stored independently of the sealed slots, including across profile restores. */
export interface VaultHead extends VaultVersion {
  readonly sequence: number;
  readonly digest: string | null;
  readonly attempt: InstallationRef<'attempt'> | null;
  readonly journal: 'clean' | 'intent' | 'denied' | 'complete';
  readonly denial: InstallationDenial | null;
  /** Only the current refresh tag is needed to distinguish a non-rotating reply. */
  readonly refreshTag: string | null;
  readonly refreshRejected: boolean;
}

/**
 * Exclusive per-installation lock. Every operation must fence stale owners.
 * The adapter verifies ownership, paths, format and integrity before returning
 * data. The independent witness must support monotonic, durable CAS. Both
 * writes include their storage barriers. No synthesis of missing records.
 */
export interface VaultWriter {
  /** Acquisition durably marks the session dirty until a verified clean release. */
  readonly cleanStart: boolean;
  current(): boolean;
  readWitness(): VaultHead | null;
  /** Indexed, append-only keyed tags across all families for this installation.
   * Keep this in the witness domain. Reads must never enumerate its history. */
  readonly spent: Pick<ReadonlySet<string>, 'size' | 'has'>;
  /** Insert all new tags uniquely in the same durable transaction as the CAS. */
  advance(before: VaultHead, after: VaultHead, additions: readonly string[]): boolean;
  readSlots(): string | null;
  replaceSlots(slots: string | null): boolean;
  release(clean: boolean): void;
}

export function requireVault(condition: unknown): asserts condition {
  if (condition !== true) throw new Error('vault unavailable');
}

export function vaultVersion(source: VaultVersion): VaultVersion {
  const { installationId, hostInstance, projectRegistration, agentIncarnation, partId,
    partRevision, revision, generation, vaultVersion, family } = source;
  return Object.freeze({ installationId, hostInstance, projectRegistration, agentIncarnation, partId,
    partRevision, revision, generation, vaultVersion, family });
}

export function matchesVersion(head: VaultHead, expected: VaultVersion): boolean {
  return isDeepStrictEqual(vaultVersion(head), vaultVersion(expected));
}

export function slotDigest(slots: string): string {
  return createHash('sha256').update(slots).digest('hex');
}

function validFence(head: VaultHead): boolean {
  const { denial, journal } = head;
  if (!denial) return denial === null && journal === 'clean';
  if (!denial.transactionId || !['disconnect', 'retire'].includes(denial.kind)
    || denial.installationId !== head.installationId || denial.hostInstance !== head.hostInstance
    || denial.projectRegistration !== head.projectRegistration || denial.agentIncarnation !== head.agentIncarnation
    || denial.partId !== head.partId || !Number.isSafeInteger(denial.generation) || denial.generation < 1
    || !Number.isSafeInteger(denial.revision) || denial.revision < 1) return false;
  if (journal === 'intent') return head.generation === denial.generation && head.revision === denial.revision;
  if (journal === 'clean') {
    return denial.kind === 'disconnect' && head.generation > denial.generation && head.revision > denial.revision;
  }
  return head.digest === null && head.generation === denial.generation + 1 && head.revision === denial.revision + 1;
}

export function readHead(writer: VaultWriter, id: InstallationId): VaultHead {
  requireVault(writer.current());
  const head = writer.readWitness();
  requireVault(head !== null && head.installationId === id && !!id
    && [head.sequence, head.revision, head.partRevision, head.generation].every(n => Number.isSafeInteger(n) && n > 0)
    && Number.isSafeInteger(head.vaultVersion) && head.vaultVersion >= 0
    && ['clean', 'intent', 'denied', 'complete'].includes(head.journal)
    && validFence(head)
    && (head.digest === null ? head.family === null && head.attempt === null && head.refreshTag === null
      : !!head.family && head.vaultVersion > 0 && /^[0-9a-f]{64}$/.test(head.digest)
        && !!head.refreshTag && writer.spent.has(head.refreshTag) === true)
    && typeof head.refreshRejected === 'boolean'
    && (!head.refreshRejected || (head.digest !== null && head.attempt === null))
    && (head.attempt === null || (typeof head.attempt === 'string' && !!head.attempt))
    && writer.spent.size === 2 * head.vaultVersion);
  requireVault(writer.current());
  return Object.freeze({ ...head, denial: head.denial && Object.freeze({ ...head.denial }) });
}

export function verifyHead(writer: VaultWriter, head: VaultHead): void {
  requireVault(isDeepStrictEqual(readHead(writer, head.installationId), head));
}

export function advance(
  writer: VaultWriter, before: VaultHead, changes: Partial<VaultHead>, additions: readonly string[] = [],
): VaultHead {
  const next = Object.freeze({ ...before, ...changes, sequence: before.sequence + 1 });
  requireVault([next.sequence, next.revision, next.generation, next.vaultVersion].every(Number.isSafeInteger));
  verifyHead(writer, before);
  requireVault(writer.advance(before, next, additions));
  verifyHead(writer, next);
  for (const tag of additions) requireVault(writer.spent.has(tag));
  return next;
}

/** A missing or mismatched snapshot is never repaired from local data. */
export function verifiedSlots(writer: VaultWriter, head: VaultHead): string | null {
  verifyHead(writer, head);
  const slots = writer.readSlots();
  requireVault(slots === null ? head.digest === null : slotDigest(slots) === head.digest);
  verifyHead(writer, head);
  return slots;
}
