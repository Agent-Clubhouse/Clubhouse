import { describe, expect, it, vi } from 'vitest';
import { checkRemoteBoardOutcome, describeBoardPreview, runRemoteBoardChange } from './GroupProjectBoardParts';
import type { RemoteBoardRetention } from '../../../plugins/builtin/group-project/useGroupProjectContext';
import type { GroupBoardAdmission, GroupBoardReceipt } from '../../../../shared/remote-group-board';

const view = { version: 1 as const, target: { groupProjectId: 'gp_board' }, revision: 'a'.repeat(64), maxPerTopic: 500, maxTotal: 2500, messageCount: 5, topicCount: 2, readProof: 'c'.repeat(64) };
const admission: GroupBoardAdmission = { operation: '00000000-0000-4000-8000-000000000000', admission: 'b'.repeat(64),
  summary: { action: 'clear', remove: 5, topics: [{ topic: 'general', remove: 2, remain: 0 }, { topic: 'ops', remove: 3, remain: 0 }] } };
const settled = (extra: Partial<GroupBoardReceipt>): GroupBoardReceipt => ({ operation: admission.operation, subject: view.target, state: 'settled', applied: true, ...extra });

function remote(overrides: Partial<RemoteBoardRetention> = {}): RemoteBoardRetention & { [K in keyof RemoteBoardRetention]: ReturnType<typeof vi.fn> } {
  return {
    read: vi.fn(async () => view),
    review: vi.fn(async () => admission),
    submit: vi.fn(async () => settled({ result: { removed: 5 } })),
    outcome: vi.fn(async () => settled({ result: { removed: 5 } })),
    ...overrides,
  } as never;
}

describe('remote board change from the board UI (#3999)', () => {
  it('shows the host\'s exact preview and submits only after the person confirms it', async () => {
    const r = remote(), confirm = vi.fn(async () => true);
    expect(await runRemoteBoardChange(r, { action: 'clear' }, confirm, 1)).toEqual({ text: 'Removed 5 messages on the other computer.' });
    expect(r.review).toHaveBeenCalledWith(view, { action: 'clear' });
    expect(confirm).toHaveBeenCalledWith(describeBoardPreview(admission.summary));
    expect(confirm.mock.calls[0][0]).toContain('general: 2 messages removed, 0 kept');
    expect(confirm.mock.calls[0][0]).toContain('ops: 3 messages removed, 0 kept');
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.submit).toHaveBeenCalledWith(admission);
  });

  it('cancelling submits nothing', async () => {
    const r = remote();
    expect(await runRemoteBoardChange(r, { action: 'clear' }, async () => false, 1)).toBeNull();
    expect(r.submit).not.toHaveBeenCalled();
  });

  it.each([
    'Error: group_board_transport_retired', 'Error: group_board_invalid_response', 'Error: group_board_request_refused', 'Error: socket hang up',
  ])('a submit that rejects (%s) never says nothing changed, and keeps the operation for a GET-only check', async message => {
    const r = remote({ submit: vi.fn(async () => { throw new Error(`Error invoking remote method 'x': ${message}`); }) });
    const outcome = await runRemoteBoardChange(r, { action: 'clear' }, async () => true, 1);
    expect(outcome?.text).not.toMatch(/Nothing was changed/);
    expect(outcome?.text).toMatch(/may already be applied/);
    expect(outcome?.operation).toBe(admission.operation);
    expect(r.submit).toHaveBeenCalledTimes(1);
    // The offered check is a GET of the same operation, and nothing is sent again.
    expect(await checkRemoteBoardOutcome(r, outcome!.operation!)).toEqual({ text: 'Removed 5 messages on the other computer.' });
    expect(r.outcome).toHaveBeenCalledWith(admission.operation);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it('a status that fails while following a pending receipt is unconfirmed, not refused', async () => {
    const r = remote({
      submit: vi.fn(async () => ({ ...settled({}), state: 'pending' as const, applied: null })),
      outcome: vi.fn(async () => { throw new Error('group_board_transport_retired'); }),
    });
    const outcome = await runRemoteBoardChange(r, { action: 'clear' }, async () => true, 1);
    expect(outcome).toMatchObject({ operation: admission.operation });
    expect(outcome?.text).not.toMatch(/Nothing was changed/);
    expect(await checkRemoteBoardOutcome(r, admission.operation)).toMatchObject({ operation: admission.operation, text: expect.stringMatching(/unavailable/) });
  });

  it('an unknown settled outcome keeps the operation for checking', async () => {
    const r = remote({ submit: vi.fn(async () => settled({ applied: null, error: 'group_board_outcome_unknown' })) });
    expect(await runRemoteBoardChange(r, { action: 'clear' }, async () => true, 1)).toMatchObject({ operation: admission.operation, text: expect.stringMatching(/could not confirm/) });
  });

  it('says what a refusal before submit means, without host text', async () => {
    const stale = remote({ submit: vi.fn(async () => settled({ applied: false, error: 'group_board_stale' })) });
    expect((await runRemoteBoardChange(stale, { action: 'clear' }, async () => true, 1))?.text).toMatch(/changed since the preview/);
    const legacy = remote({ read: vi.fn(async () => { throw new Error("Error invoking remote method 'x': Error: group_board_host_unsupported"); }) });
    expect(await runRemoteBoardChange(legacy, { action: 'clear' }, async () => true, 1)).toEqual({ text: expect.stringMatching(/newer Clubhouse/) });
    expect(legacy.review).not.toHaveBeenCalled();
    expect(legacy.submit).not.toHaveBeenCalled();
  });

  it('describes a retention preview with its limits', () => {
    expect(describeBoardPreview({ action: 'retention', maxPerTopic: 2, maxTotal: 4, remove: 0, topics: [] }))
      .toBe('Save 2 per topic and 4 in total on the other computer? No messages will be removed.');
  });
});
