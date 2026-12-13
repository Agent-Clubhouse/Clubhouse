import type { InstallationDenial } from '../../../shared/mcp-installation';
import { denialOrder } from './effect-order';
import { advance, matchesVersion, requireVault, verifyHead, type VaultHead, type VaultWriter } from './rollback';

/** Synchronous local effects under the writer. No network operations. */
export interface DenialEffects {
  invalidate(denial: InstallationDenial): boolean;
  acknowledge(denial: InstallationDenial): boolean;
  remove(denial: InstallationDenial): boolean;
}

export function commitDenial(writer: VaultWriter, head: VaultHead): VaultHead {
  requireVault(head.journal === 'intent' && head.denial !== null);
  return advance(writer, head, {
    journal: 'denied', generation: head.generation + 1, revision: head.revision + 1,
    attempt: null, family: null, digest: null, refreshTag: null, refreshRejected: false,
  });
}

export function denialIntent(request: InstallationDenial): InstallationDenial {
  const { installationId, revision, generation, partId, partRevision, hostInstance, projectRegistration,
    agentIncarnation, kind, transactionId } = request;
  return Object.freeze({ installationId, revision, generation, partId, partRevision, hostInstance,
    projectRegistration, agentIncarnation, kind, transactionId });
}

/** The caller closes admission before entering, including on writer failure. */
export function recordDenial(
  writer: VaultWriter, current: VaultHead, request: InstallationDenial, effects: DenialEffects,
): VaultHead {
  const denial = denialIntent(request);
  const { kind, transactionId } = denial;
  requireVault((kind === 'disconnect' || kind === 'retire') && !!transactionId
    && matchesVersion(current, { ...denial, family: current.family, vaultVersion: current.vaultVersion })
    && (current.journal === 'clean' || (current.journal === 'complete' && kind === 'retire'))
    && current.denial?.kind !== 'retire');
  let head = current;
  for (const step of denialOrder(kind)) {
    verifyHead(writer, head);
    switch (step) {
      case 'close-admission': break;
      case 'journal-intent':
        head = advance(writer, head, { journal: 'intent', denial });
        break;
      case 'commit-retirement':
      case 'commit-denial':
        head = commitDenial(writer, head);
        break;
      case 'invalidate-live-state':
        requireVault(effects.invalidate(denial));
        break;
      case 'acknowledge-denial':
        requireVault(effects.acknowledge(denial));
        break;
      case 'perform-destructive-effect':
        requireVault(writer.replaceSlots(null));
        verifyHead(writer, head);
        requireVault(writer.readSlots() === null);
        verifyHead(writer, head);
        requireVault(effects.remove(denial));
        break;
      case 'complete-intent':
        head = advance(writer, head, { journal: 'complete' });
        break;
    }
  }
  return head;
}
