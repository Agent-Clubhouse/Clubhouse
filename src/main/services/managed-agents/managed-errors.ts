import type { ManagedErrorCode } from '../../../shared/managed-agents-types';

export class ManagedError extends Error {
  /**
   * What the remote write mapper goes by. It covers subclasses, and the packaged
   * build renames classes, so a class name can't be relied on.
   */
  readonly isManagedError = true;
  readonly telemetryName = 'ManagedError';

  constructor(readonly code: ManagedErrorCode, message?: string) {
    super(message ?? code);
  }
}

export interface ManagedPartCreationReceipt {
  partId: string;
  revision: number;
  catalog: 'committed';
  metadata: 'saved' | 'not_saved';
  unfinishedStage: 'metadata' | 'readback';
  recovery: string;
}

export class ManagedPartCreationError extends ManagedError {
  constructor(readonly receipt: ManagedPartCreationReceipt) {
    super('failed', `Library part ${receipt.partId} was created, but ${receipt.unfinishedStage} did not finish. Do not retry creation. ${receipt.recovery}`);
  }
}

/**
 * A delete that stopped after the part left the catalog (#5393). Its content is
 * gone, so deleting again can't finish the work: the message says what is done
 * and what is left.
 */
export class ManagedPartDeletionError extends ManagedError {
  constructor(left: { name: string; updated: string[]; notUpdated: string[]; unusedCopies: string[]; templates: string[] }) {
    super('failed', [
      `${left.name} was deleted from the library, but the cleanup didn't finish.`,
      left.updated.length > 0 && `Agents updated: ${left.updated.join(', ')}.`,
      left.notUpdated.length > 0 && `Not updated: ${left.notUpdated.join(', ')}. It's skipped when they start.`,
      left.unusedCopies.length > 0 && `Copies made but not given to an agent: ${left.unusedCopies.join(', ')}.`,
      left.templates.length > 0 && `Templates that still list it: ${left.templates.join(', ')}.`,
    ].filter(Boolean).join(' '));
  }
}
