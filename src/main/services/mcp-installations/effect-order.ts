/**
 * Pure ordering model for one affected installation. A step must complete
 * before its successor. A durable step includes the storage barrier. On an
 * uncertain result stop the sequence and recover with admission closed.
 */
export function denialOrder(kind: 'disconnect' | 'retire') {
  return Object.freeze([
    'close-admission',
    'journal-intent',
    kind === 'retire' ? 'commit-retirement' : 'commit-denial',
    'invalidate-live-state',
    'acknowledge-denial',
    'perform-destructive-effect',
    'complete-intent',
  ] as const);
}

export type JournalState = 'clean' | 'uncertain' | 'intent' | 'denied' | 'complete';

export interface RecoveryEvidence {
  readonly continuity: 'verified' | 'unknown';
  readonly journal: JournalState;
  readonly snapshot: 'reconciled' | 'ambiguous';
  readonly backendAndWitness: 'verified' | 'unknown';
}

type RecoveryStep =
  | 'close-admission' | 'acquire-writer' | 'rotate-boot-epoch' | 'invalidate-volatile-state'
  | 'verify-ledger-owners-journal' | 'replay-denials-and-retirements' | 'restore-opt-in-and-cancellation-fences'
  | 'commit-outstanding-denial' | 'reconcile-destructive-intent' | 'quarantine'
  | 'reconcile-snapshots-and-versions' | 'retire-reservations' | 'discard-invalid-stages'
  | 'fence-unresolved-attempts' | 'check-backend-and-witness' | 'expire-jobs'
  | 'count-interrupted-sends' | 'preserve-replacement-fences' | 'select-eligible-jobs'
  | 'rebuild-approved-plans' | 'recheck-grants' | 'require-fresh-admission';

/**
 * Every boot starts from the beginning, including a crash during recovery.
 * Replay fences before examining records for use. Reconcile an interrupted
 * effect against its journal, never blindly repeat it. No step grants access.
 */
export function recoveryOrder(evidence: RecoveryEvidence): readonly RecoveryStep[] {
  const steps: RecoveryStep[] = [
    'close-admission', 'acquire-writer', 'rotate-boot-epoch', 'invalidate-volatile-state',
    'verify-ledger-owners-journal',
  ];
  const quarantine = () => Object.freeze([...steps, 'quarantine'] as const);
  if (evidence.continuity !== 'verified') return quarantine();

  steps.push('replay-denials-and-retirements', 'restore-opt-in-and-cancellation-fences');
  if (evidence.journal === 'uncertain') return quarantine();
  if (evidence.journal === 'intent') steps.push('commit-outstanding-denial');
  if (evidence.journal === 'intent' || evidence.journal === 'denied') {
    steps.push('reconcile-destructive-intent');
    return quarantine();
  }

  steps.push('reconcile-snapshots-and-versions', 'retire-reservations', 'discard-invalid-stages',
    'fence-unresolved-attempts');
  if (evidence.snapshot !== 'reconciled') return quarantine();

  steps.push('check-backend-and-witness');
  if (evidence.backendAndWitness !== 'verified') return quarantine();
  steps.push('expire-jobs', 'count-interrupted-sends', 'preserve-replacement-fences', 'select-eligible-jobs');
  if (evidence.journal === 'clean') {
    steps.push('rebuild-approved-plans', 'recheck-grants', 'require-fresh-admission');
  }
  return Object.freeze(steps);
}
