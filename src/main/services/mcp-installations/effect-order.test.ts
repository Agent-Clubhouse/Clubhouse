import { describe, expect, it } from 'vitest';
import { denialOrder, recoveryOrder, type JournalState, type RecoveryEvidence } from './effect-order';

const clean: RecoveryEvidence = {
  continuity: 'verified', journal: 'clean', snapshot: 'reconciled', backendAndWitness: 'verified',
};

const boot = [
  'close-admission', 'acquire-writer', 'rotate-boot-epoch', 'invalidate-volatile-state',
  'verify-ledger-owners-journal', 'replay-denials-and-retirements', 'restore-opt-in-and-cancellation-fences',
];

describe('denial and retirement', () => {
  for (const kind of ['disconnect', 'retire'] as const) {
    const order = denialOrder(kind);
    const commit = kind === 'retire' ? 'commit-retirement' : 'commit-denial';

    it(`journals and fences before acknowledging or performing ${kind}`, () => {
      expect(order).toEqual([
        'close-admission', 'journal-intent', commit, 'invalidate-live-state',
        'acknowledge-denial', 'perform-destructive-effect', 'complete-intent',
      ]);
    });

    for (let completed = 0; completed <= order.length; completed++) {
      it(`keeps ${kind} denied on a crash after ${completed} steps`, () => {
        const prefix = order.slice(0, completed);
        // Only durable writes survive. An unclean stop without an intact intent is ambiguous.
        let journal: JournalState = 'uncertain';
        if (prefix.includes('journal-intent')) journal = 'intent';
        if (prefix.includes(commit)) journal = 'denied';
        if (prefix.includes('complete-intent')) journal = 'complete';
        const recovered = recoveryOrder({ ...clean, journal });

        expect(recovered.slice(0, boot.length)).toEqual(boot);
        expect(recovered).not.toContain('rebuild-approved-plans');
        if (journal !== 'complete') expect(recovered.at(-1)).toBe('quarantine');
        if (journal === 'intent') {
          expect(recovered.slice(boot.length)).toEqual([
            'commit-outstanding-denial', 'reconcile-destructive-intent', 'quarantine',
          ]);
        }
        if (journal === 'denied') {
          expect(recovered.slice(boot.length)).toEqual(['reconcile-destructive-intent', 'quarantine']);
        }
      });
    }
  }
});

describe('boot recovery', () => {
  it('restores fences before considering jobs or rebuilding plans', () => {
    expect(recoveryOrder(clean)).toEqual([
      ...boot, 'reconcile-snapshots-and-versions', 'retire-reservations', 'discard-invalid-stages',
      'fence-unresolved-attempts', 'check-backend-and-witness', 'expire-jobs', 'count-interrupted-sends',
      'preserve-replacement-fences', 'select-eligible-jobs', 'rebuild-approved-plans', 'recheck-grants',
      'require-fresh-admission',
    ]);
  });

  it.each(['clean', 'intent', 'denied', 'complete'] as const)(
    'replays durable fences on a second crash during %s recovery', journal => {
      const order = recoveryOrder({ ...clean, journal });
      for (let completed = 0; completed <= order.length; completed++) {
        const prefix = order.slice(0, completed);
        // An interrupted clean boot now has uncertain continuity. A journaled
        // intent survives, including any denial made durable during replay.
        const durable = prefix.includes('commit-outstanding-denial') ? 'denied'
          : journal === 'clean' ? 'uncertain' : journal;
        const retry = recoveryOrder({ ...clean, journal: durable });
        expect(retry.slice(0, boot.length)).toEqual(boot);
        expect(retry).not.toContain('rebuild-approved-plans');
        expect(retry.includes('commit-outstanding-denial')).toBe(durable === 'intent');
        expect(retry.includes('reconcile-destructive-intent')).toBe(durable === 'intent' || durable === 'denied');
        if (durable !== 'complete') expect(retry.at(-1)).toBe('quarantine');
      }
    },
  );

  it.each([
    { continuity: 'unknown' },
    { journal: 'uncertain' },
    { snapshot: 'ambiguous' },
    { backendAndWitness: 'unknown' },
  ] as const)('stops on insufficient evidence %o', failure => {
    const order = recoveryOrder({ ...clean, ...failure });
    expect(order.at(-1)).toBe('quarantine');
    expect(order).not.toContain('select-eligible-jobs');
    expect(order).not.toContain('rebuild-approved-plans');
  });
});
