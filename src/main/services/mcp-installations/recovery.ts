import type { InstallationDenial, InstallationId } from '../../../shared/mcp-installation';
import { commitDenial } from './denials';
import { recoveryOrder } from './effect-order';
import { readHead, requireVault, verifiedSlots, verifyHead, type VaultHead, type VaultWriter } from './rollback';

export interface RecoveryHost {
  /** Replace the boot epoch and invalidate outstanding leases before returning. */
  reset(): boolean;
  /** Check owner and ledger continuity, independently of credential storage. */
  verify(head: VaultHead): boolean;
  replay(denial: InstallationDenial): boolean;
  restoreFences(): boolean;
  /** Inspect and record an interrupted local removal without retrying it. */
  reconcileRemoval(denial: InstallationDenial): boolean;
  /** Reconcile the registry, reservations and stages. Never perform external effects. */
  reconcile(head: VaultHead): boolean;
}

/**
 * Vault portion of boot only. The writer is already held and admission closed.
 * The host is still responsible for jobs, plan rebuilding and fresh admission.
 * A dirty previous exit cannot establish authority, even with a matching snapshot.
 */
export function recoverVault(
  writer: VaultWriter, id: InstallationId, host: RecoveryHost, strong: () => boolean,
): VaultHead {
  requireVault(writer.current());
  requireVault(host.reset());
  let head = readHead(writer, id);
  requireVault(host.verify(head));
  // Evaluate evidence in order. Each check below must succeed to reach the next step.
  const order = recoveryOrder({
    continuity: 'verified', journal: head.journal, snapshot: 'reconciled', backendAndWitness: 'verified',
  });
  for (const step of order) {
    verifyHead(writer, head);
    switch (step) {
      case 'replay-denials-and-retirements':
        if (head.denial) requireVault(host.replay(head.denial));
        break;
      case 'restore-opt-in-and-cancellation-fences':
        requireVault(host.restoreFences());
        break;
      case 'commit-outstanding-denial':
        head = commitDenial(writer, head);
        break;
      case 'reconcile-destructive-intent':
        requireVault(head.denial !== null && host.reconcileRemoval(head.denial));
        break;
      case 'quarantine':
        throw new Error('vault unavailable');
      case 'reconcile-snapshots-and-versions':
        requireVault(host.reconcile(head));
        break;
      case 'fence-unresolved-attempts':
        requireVault(head.attempt === null);
        break;
      case 'check-backend-and-witness':
        requireVault(writer.cleanStart);
        verifiedSlots(writer, head);
        if (head.journal === 'clean') requireVault(strong());
        verifyHead(writer, head);
        return head;
    }
  }
  throw new Error('vault unavailable');
}
