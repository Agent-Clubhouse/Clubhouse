import { describe, expect, it } from 'vitest';
import { isUpdateRecoveryAction } from './annex-update-recovery';
describe('fixed update recovery intent', () => {
  it('offers only check, request and an explicit human update answer', () => {
    for (const action of [{ kind: 'check' }, { kind: 'request' }, { kind: 'answer', requestId: 'r', choice: 'decline' }, { kind: 'answer', requestId: 'r', choice: 'allow_once', updateMode: 'when_idle' }]) expect(isUpdateRecoveryAction(action)).toBe(true);
    for (const action of [{ kind: 'agent.start' }, { kind: 'request', approve: true }, { kind: 'answer', requestId: 'r', choice: 'allow_once' }, { kind: 'answer', requestId: 'r', choice: 'allow_lasting' }, { kind: 'answer', requestId: 'r', choice: 'decline', updateMode: 'now' }]) expect(isUpdateRecoveryAction(action)).toBe(false);
  });
});
