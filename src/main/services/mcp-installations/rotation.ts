import { randomUUID } from 'node:crypto';
import type { InstallationRef } from '../../../shared/mcp-installation';
import {
  advance, matchesVersion, requireVault, slotDigest, vaultVersion, verifiedSlots, verifyHead,
  type VaultHead, type VaultVersion, type VaultWriter,
} from './rollback';

type Family = InstallationRef<'family'>;
export type Attempt = InstallationRef<'attempt'>;
export type Rotation =
  | { readonly kind: 'connect' | 'rotate'; readonly family: Family }
  | { readonly kind: 'refresh'; readonly attempt: Attempt };

export interface SealedSlots {
  readonly slots: string;
  readonly tags: readonly string[];
}

/** Reserve durably before the broker can submit the single-use value. */
export function reserveRefresh(writer: VaultWriter, head: VaultHead, expected: VaultVersion): VaultHead {
  requireVault(matchesVersion(head, expected) && head.journal === 'clean'
    && head.digest !== null && head.attempt === null && !head.refreshRejected);
  verifiedSlots(writer, head);
  return advance(writer, head, { attempt: randomUUID() as Attempt });
}

export function successor(head: VaultHead, change: Rotation): VaultVersion {
  const version = vaultVersion(head);
  const vaultVersionNext = head.vaultVersion + 1;
  requireVault(Number.isSafeInteger(vaultVersionNext) && head.denial?.kind !== 'retire');
  if (change.kind === 'refresh') {
    requireVault(head.journal === 'clean' && head.digest !== null && !!head.attempt && head.attempt === change.attempt);
    return { ...version, vaultVersion: vaultVersionNext };
  }
  requireVault(!!change.family && head.family !== change.family && head.attempt === null);
  if (change.kind === 'connect') {
    requireVault(head.digest === null && (head.journal === 'clean' || head.journal === 'complete'));
  } else {
    requireVault(change.kind === 'rotate' && head.digest !== null && head.journal === 'clean');
  }
  // Initial provisioning uses the created registry version. Replacement and
  // reconnect require a new generation. A refresh only replaces sealed slots.
  const increment = head.vaultVersion === 0 && head.journal === 'clean' ? 0 : 1;
  return { ...version, family: change.family, vaultVersion: vaultVersionNext,
    generation: head.generation + increment, revision: head.revision + increment };
}

/** A crash between the two barriers leaves a digest mismatch, never a usable partial write. */
export function publishRotation(
  writer: VaultWriter, head: VaultHead, next: VaultVersion, sealed: SealedSlots, strong: (written: boolean) => boolean,
): VaultHead {
  const { slots, tags } = sealed;
  requireVault(tags.length === 2 && tags[0] !== tags[1] && tags.every(tag => writer.spent.has(tag) === false));
  verifiedSlots(writer, head);
  requireVault(strong(false));
  requireVault(writer.replaceSlots(slots));
  verifyHead(writer, head);
  requireVault(writer.readSlots() === slots);
  requireVault(strong(true));
  const committed = advance(writer, head, {
    ...next, digest: slotDigest(slots), refreshTag: tags[1], refreshRejected: false, journal: 'clean', attempt: null,
  }, tags);
  verifiedSlots(writer, committed);
  requireVault(strong(true));
  return committed;
}
