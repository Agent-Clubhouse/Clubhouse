import { describe, expect, it, vi } from 'vitest';
import type { Action, FailoverProviderStep } from '../../../shared/actions';
import type { FailoverLedger, StepContext } from './engine-ports';
import { failoverLedgerKey, PENDING_FAILOVER_INTERACTION, runFailover, type FailoverDeps, type FailoverTarget } from './quota-failover';

const now = 1_800_000_000_000;
const target: FailoverTarget = { id: 'a', label: 'Release lead', provider: 'claude-code', access: 'ask', running: true };
const step: FailoverProviderStep = {
  kind: 'failover_provider', target: { kind: 'agent', agentId: target.id }, fallbackProviders: ['claude-code', 'codex-cli', 'copilot-cli'],
  allowLossyHandoff: true, cooldownMinutes: 30,
};

function harness(ledger?: FailoverLedger) {
  const ctx: StepContext = { action: { id: 'action' } as Action, chain: [], runId: 'run', failoverLedger: ledger };
  const deps = {
    now: () => now,
    targets: vi.fn<FailoverDeps<FailoverTarget>['targets']>().mockResolvedValue([target]),
    candidateRefusal: vi.fn<FailoverDeps<FailoverTarget>['candidateRefusal']>().mockResolvedValue(null),
    migrate: vi.fn<FailoverDeps<FailoverTarget>['migrate']>().mockResolvedValue('Moved with a lossy summary handoff.'),
    audit: vi.fn<FailoverDeps<FailoverTarget>['audit']>().mockResolvedValue(undefined),
  };
  return { ctx, deps };
}

describe('quota failover planning', () => {
  it('lists earlier candidate refusals and previews the ordered selection without migrating or auditing', async () => {
    const { ctx, deps } = harness();
    deps.candidateRefusal.mockResolvedValueOnce('quota limit reached');
    const result = await runFailover(step, ctx, deps, true);
    expect(result).toMatchObject({ outcome: 'done', detail: expect.stringMatching(/to copilot-cli.*claude-code.*codex-cli: quota limit reached/) });
    expect(deps.candidateRefusal.mock.calls.map(([provider]) => provider)).toEqual(['codex-cli', 'copilot-cli']);
    expect(deps.migrate).not.toHaveBeenCalled();
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it('says in the preview when the chosen provider has no verified headroom', async () => {
    const { ctx, deps } = harness();
    const candidateNote = vi.fn(() => 'headroom unverified (quota unknown)');
    const result = await runFailover(step, ctx, { ...deps, candidateNote }, true);
    expect(result.detail).toContain('codex-cli: headroom unverified (quota unknown).');
    expect(candidateNote).toHaveBeenCalledExactlyOnceWith('codex-cli', now);
  });

  it('refuses a pending interaction before evaluating any candidate and audits execution', async () => {
    const { ctx, deps } = harness();
    deps.targets.mockResolvedValue([{ ...target, refusal: PENDING_FAILOVER_INTERACTION }]);
    expect(await runFailover(step, ctx, deps, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining(PENDING_FAILOVER_INTERACTION) });
    expect(deps.candidateRefusal).not.toHaveBeenCalled();
    expect(deps.migrate).not.toHaveBeenCalled();
    expect(deps.audit).toHaveBeenCalledWith(step, ctx, expect.any(Object), expect.objectContaining({ code: 'target_unsafe' }));
  });

  it('applies cooldown to the individual target even with another action and skips providers it recently left', async () => {
    const get = vi.fn<FailoverLedger['get']>().mockReturnValue({
      lastFailoverAt: now - 29 * 60_000, recentProviders: [{ provider: 'codex-cli', at: now - 29 * 60_000 }],
    });
    const ledger = { get, record: vi.fn<FailoverLedger['record']>() };
    const { ctx, deps } = harness(ledger);
    expect(await runFailover(step, ctx, deps, true)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('cooldown') });
    get.mockReturnValue({ lastFailoverAt: now - 31 * 60_000, recentProviders: [{ provider: 'codex-cli', at: now - 31 * 60_000 }] });
    expect(await runFailover(step, ctx, deps, true)).toMatchObject({ outcome: 'done', detail: expect.stringMatching(/to copilot-cli.*codex-cli: recently switched away/) });
    expect(get).toHaveBeenCalledWith(failoverLedgerKey(target.id));
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('skips a fallback whose chat permissions cannot preserve Access', async () => {
    const { ctx, deps } = harness();
    deps.targets.mockResolvedValue([{ ...target, access: 'auto' }]);
    const input = { ...step, fallbackProviders: ['copilot-cli', 'codex-cli'] } as FailoverProviderStep;
    expect(await runFailover(input, ctx, deps, false)).toMatchObject({ outcome: 'done', detail: expect.stringContaining('copilot-cli: cannot preserve') });
    expect(deps.migrate).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex-cli' }), input, ctx);
  });
});
