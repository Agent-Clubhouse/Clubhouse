import { describe, expect, it, vi } from 'vitest';
import { appLog } from '../log-service';
import { appendSettingsAudit, withSettingsSurface } from '../settings-audit';
import { readRestartReceipt, restartWithReceipt, type ManagedRestartReceipt } from './activation-receipts';
import { ManagedError } from './service';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../settings-audit', async (importOriginal) => ({
  ...await importOriginal<typeof import('../settings-audit')>(),
  appendSettingsAudit: vi.fn(),
}));

const input = {
  agentId: 'agent-1', fresh: false, whenTurnEnds: true,
  requestedParts: [{ id: 'lint', revision: 1 }, { id: 'build', revision: 7 }],
};
const requested: ManagedRestartReceipt = { ...input, id: 'receipt-1', requestedAt: '2026-01-02T03:04:05Z', outcome: 'requested' };
const finishedAt = '2026-01-02T03:04:06Z';

describe('readRestartReceipt', () => {
  it('requires every intent field but allows a restart with no requested parts', () => {
    const empty: ManagedRestartReceipt = { ...requested, requestedParts: [] };
    expect(readRestartReceipt(empty)).toStrictEqual(empty);
    for (const field of Object.keys(requested)) {
      const incomplete: Record<string, unknown> = { ...requested };
      delete incomplete[field];
      expect(readRestartReceipt(incomplete), `missing ${field}`).toBeNull();
    }
  });

  it('keeps only receipt fields and requested part identities and revisions', () => {
    const completed = { ...requested, actorId: 'owner', finishedAt, outcome: 'completed', resumed: false, noSession: true };
    expect(readRestartReceipt({
      ...completed, error: 'private', config: { path: '/local' },
      requestedParts: input.requestedParts.map(part => ({ ...part, content: 'private' })),
    })).toStrictEqual(completed);
  });

  it('keeps only boolean resumed, true noSession and the known failure code', () => {
    expect(readRestartReceipt({ ...requested, resumed: 'yes', noSession: false, failure: 'internal error' })).toStrictEqual(requested);
    const failed = { ...requested, outcome: 'failed', failure: 'restart_failed', finishedAt };
    expect(readRestartReceipt(failed)).toStrictEqual(failed);
    const completed = { ...requested, outcome: 'completed', resumed: true, finishedAt };
    expect(readRestartReceipt({ ...completed, noSession: 'true' })).toStrictEqual(completed);
  });

  it('rejects malformed records, non-catalog ids, bad dates and unknown outcomes', () => {
    expect(readRestartReceipt(null)).toBeNull();
    expect(readRestartReceipt([])).toBeNull();
    for (const invalid of [
      { id: 'constructor' }, { agentId: 'bad/id' }, { actorId: 'bad id' },
      { requestedAt: 'yesterday' }, { requestedAt: 2026 }, { finishedAt: 'invalid' }, { whenTurnEnds: 0 },
      { fresh: 'false' }, { outcome: 'done' }, { requestedParts: {} },
    ]) {
      expect(readRestartReceipt({ ...requested, ...invalid }), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('rejects the entire receipt for one invalid part or non-positive or fractional revision', () => {
    for (const part of [null, { id: 'bad/id', revision: 1 }, { id: 'build', revision: 0 }, { id: 'build', revision: 1.5 }]) {
      expect(readRestartReceipt({ ...requested, requestedParts: [input.requestedParts[0], part] })).toBeNull();
    }
  });
});

const audit = { surface: 'system', scope: 'agent', targetId: input.agentId, changed: true };
const requestedAudit = { ...audit, key: 'managed.restart.requested', outcome: 'ok' };
const failedAudit = { ...audit, key: 'managed.restart.failed', outcome: 'error', code: 'restart_failed' };
const guidance = 'Inspect its lifecycle receipt and current target state before retrying. Provider loading is not confirmed.';

function recording(failOn?: ManagedRestartReceipt['outcome']) {
  const started = Date.now();
  const writes: ManagedRestartReceipt[] = [];
  const events: string[] = [];
  vi.mocked(appendSettingsAudit).mockImplementation(async row => { events.push(row.key); });
  async function save(receipt: ManagedRestartReceipt) {
    writes.push(receipt);
    if (receipt.outcome === failOn) throw new Error('private storage error');
    // Make intent and outcome distinguishable even for a restart that returns immediately.
    if (receipt.outcome === 'requested') {
      await vi.waitUntil(() => Date.now() > Date.parse(receipt.requestedAt), { interval: 1 });
    }
    events.push(`saved ${receipt.outcome}`);
  }
  function expectTimestamps() {
    const [intent, outcome] = writes;
    const start = Date.parse(intent.requestedAt);
    const end = Date.parse(outcome.finishedAt!);
    expect(start).toBeGreaterThanOrEqual(started);
    expect(end).toBeGreaterThan(start);
    expect(end).toBeLessThanOrEqual(Date.now());
  }
  return { writes, events, save, expectTimestamps };
}

describe('restartWithReceipt', () => {
  it.each([
    { resumed: true, noSession: false },
    { resumed: false, noSession: true },
  ])('persists intent before restart and completion before audit for %o', async result => {
    const { writes, save, events, expectTimestamps } = recording();
    const origin = { surface: 'mcp', actorId: 'owner' };
    const response = { ...result, internal: 'not for the receipt' };
    const returned = await withSettingsSurface('mcp', 'owner', () => restartWithReceipt(input, save, async () => {
      events.push('restart');
      return response;
    }));

    expect(returned).toBe(response);
    expect(events).toStrictEqual(['saved requested', 'managed.restart.requested', 'restart', 'saved completed', 'managed.restart.completed']);
    const [intent, completed] = writes;
    expect(intent).toStrictEqual({
      ...input, id: expect.stringMatching(/^[a-f0-9-]{36}$/), requestedAt: expect.any(String), outcome: 'requested', actorId: 'owner',
    });
    expect(completed).toStrictEqual({
      ...intent, outcome: 'completed', finishedAt: expect.any(String), resumed: result.resumed, ...(result.noSession && { noSession: true }),
    });
    expectTimestamps();
    expect(vi.mocked(appendSettingsAudit).mock.calls).toStrictEqual([
      [{ ...requestedAudit, ...origin }],
      [{ ...audit, ...origin, key: 'managed.restart.completed', outcome: 'ok' }],
    ]);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('aborts before restart and audit if the intent cannot be saved', async () => {
    const { save, writes } = recording('requested');
    const restart = vi.fn(async () => ({ resumed: true }));
    await expect(restartWithReceipt(input, save, restart)).rejects.toMatchObject({
      isManagedError: true, code: 'failed',
      message: 'Restart was not attempted because its intent receipt could not be saved. Check local storage before retrying.',
    });
    expect(writes.map(r => r.outcome)).toEqual(['requested']);
    expect(restart).not.toHaveBeenCalled();
    expect(appendSettingsAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['  Target changed  ', 'Target changed.'],
    ['Stopped.', 'Stopped.'],
    ['Wait!', 'Wait!'],
    ['Retry?', 'Retry?'],
  ])('explains a managed refusal (%s) without persisting its text', async (reason, punctuated) => {
    const { save, writes, events, expectTimestamps } = recording();
    await expect(restartWithReceipt(input, save, async () => { throw new ManagedError('stale', reason); }))
      .rejects.toMatchObject({ isManagedError: true, code: 'stale', message: `Managed restart failed. ${punctuated} ${guidance}` });

    const [intent, failed] = writes;
    expect(intent).not.toHaveProperty('actorId');
    expect(failed).toStrictEqual({ ...intent, outcome: 'failed', finishedAt: expect.any(String), failure: 'restart_failed' });
    expectTimestamps();
    expect(events).toStrictEqual(['saved requested', 'managed.restart.requested', 'saved failed', 'managed.restart.failed']);
    expect(vi.mocked(appendSettingsAudit).mock.calls).toStrictEqual([[requestedAudit], [failedAudit]]);
    expect(appLog).toHaveBeenCalledExactlyOnceWith('core:managed', 'warn', 'Managed restart failed', {
      meta: { agentId: input.agentId, receiptId: intent.id, code: 'stale' },
    });
  });

  it('warns if the failed receipt cannot be saved and still audits and reports a safe foreign error', async () => {
    const { save, writes } = recording('failed');
    const error = Object.assign(new Error('private provider error'), { code: 'private-code' });
    await expect(restartWithReceipt(input, save, async () => { throw error; }))
      .rejects.toMatchObject({ isManagedError: true, code: 'failed', message: `Managed restart failed. ${guidance}` });
    expect(writes.map(r => r.outcome)).toEqual(['requested', 'failed']);
    expect(vi.mocked(appendSettingsAudit).mock.calls).toStrictEqual([[requestedAudit], [failedAudit]]);
    const meta = { agentId: input.agentId, receiptId: writes[0].id };
    expect(vi.mocked(appLog).mock.calls).toStrictEqual([
      ['core:managed', 'warn', 'Could not persist a failed restart receipt', { meta }],
      ['core:managed', 'warn', 'Managed restart failed', { meta: { ...meta, code: 'restart_failed' } }],
    ]);
  });

  it('warns against retry and withholds the completion audit when the restart returned but saving failed', async () => {
    const { save, writes } = recording('completed');
    await expect(restartWithReceipt(input, save, async () => ({ resumed: false }))).rejects.toMatchObject({
      isManagedError: true, code: 'failed',
      message: 'The restart returned, but its outcome receipt could not be saved. Do not retry automatically; inspect the running agent. Provider loading is not confirmed.',
    });
    expect(writes.map(r => r.outcome)).toEqual(['requested', 'completed']);
    expect(writes[1]).not.toHaveProperty('noSession');
    expect(vi.mocked(appendSettingsAudit).mock.calls).toStrictEqual([[requestedAudit]]);
    expect(appLog).not.toHaveBeenCalled();
  });
});
