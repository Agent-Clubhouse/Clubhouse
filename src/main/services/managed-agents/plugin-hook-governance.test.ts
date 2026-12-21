import { beforeEach, describe, expect, it } from 'vitest';
import { PluginHookGovernance } from './plugin-hook-governance';
import type { ExecutionAdmissionBinding } from './execution-plan';
import { hookInput, planHook, TEST_HOOK_EVIDENCE } from './__fixtures__/plugin-hooks';

let ledger: PluginHookGovernance;
let clock: number;
beforeEach(() => { clock = 1000; ledger = new PluginHookGovernance(TEST_HOOK_EVIDENCE, () => clock); });
const reviewer = 'renderer:human';
function approve(input = hookInput()) {
  const proposal = ledger.propose(input, reviewer);
  const review = ledger.review(input, reviewer, proposal.reviewId!, proposal.executionPlanDigest.sha256);
  expect(review.files).toHaveLength(2);
  return ledger.approve(input, reviewer, proposal.reviewId!, proposal.executionPlanDigest.sha256);
}

describe('exact-plan human hook admission', () => {
  it('requires the complete review, never a grant or confirmation token', () => {
    const input = hookInput(), proposed = ledger.propose(input, reviewer);
    expect(() => ledger.approve(input, reviewer, proposed.reviewId!, proposed.executionPlanDigest.sha256)).toThrow('not completely reviewed');
    expect(() => ledger.review(input, 'mcp:allow', proposed.reviewId!, proposed.executionPlanDigest.sha256)).toThrow('stale');
    expect(() => ledger.review(input, reviewer, 'confirmation-token', proposed.executionPlanDigest.sha256)).toThrow('stale');
    expect(approve(input)).toMatchObject({ state: 'approved', registration: 'not_registered' });
  });
  it('preserves only existing unrevoked same-target admission on identical canonical re-import', () => {
    const input = hookInput(), approved = approve(input), identical = planHook({ ...input, current: () => {} });
    expect(identical.digest).toEqual(input.digest);
    expect(ledger.propose(identical, reviewer)).toMatchObject({ state: 'approved', reviewId: approved.reviewId });
    ledger.revoke(identical, approved.reviewId!);
    expect(ledger.status(input).state).toBe('revoked');
    expect(ledger.propose(identical, reviewer)).toMatchObject({ state: 'proposed' });
    expect(ledger.status(planHook({ ...input, pluginId: 'fork' })).state).toBe('unapproved');
    expect(new PluginHookGovernance(TEST_HOOK_EVIDENCE).status(input).state).toBe('unapproved');
  });
  const generations: Array<keyof ExecutionAdmissionBinding> = ['host', 'project', 'incarnation', 'lifecycle', 'policy', 'authorization', 'runner', 'adapter',
    'composition', 'callbackChannel', 'nativeIsolation', 'externalBindingsGeneration', 'cwd', 'env', 'data', 'resources'];
  it.each(generations)('invalidates after %s binding/generation changes', key => {
    const input = hookInput(); approve(input);
    const changed = planHook({ ...input, binding: { ...input.binding, [key]: 'changed' } });
    expect(changed.digest).not.toEqual(input.digest);
    expect(ledger.status(changed).state).not.toBe('approved');
  });
  it('invalidates non-executable supporting data and every hook contract field', () => {
    const input = hookInput(); approve(input);
    const changed = planHook({ ...input, inventory: input.inventory.map(file => file.path.endsWith('json') ? { ...file, content: '{"deny":true}' } : file) });
    expect(changed.digest).not.toEqual(input.digest);
    expect(ledger.status(changed).state).toBe('stale');
    const changes = [{ ...input.hook, args: ['guard.js', 'changed'] }, { ...input.hook, async: true }, { ...input.hook, timeoutSeconds: 59 },
      { ...input.hook, envVars: ['SAFE_NAME'] }, { ...input.hook, cwdPolicy: 'worktree' as const }, { ...input.hook, outputContract: 'observational' as const },
      { ...input.hook, matcher: { language: 'exact' as const, dialect: 'clubhouse', pattern: 'Bash' } }];
    for (const hook of changes) expect(planHook({ ...input, hook }).digest).not.toEqual(input.digest);
  });
  it('expires, cancels, denies and refuses an earlier reviewer or digest', () => {
    const input = hookInput(), proposal = ledger.propose(input, reviewer);
    clock += 600001;
    expect(ledger.status(input).state).toBe('expired');
    expect(() => ledger.review(input, reviewer, proposal.reviewId!, input.digest.sha256)).toThrow('expired');
    const next = ledger.propose(input, reviewer);
    ledger.deny(input, reviewer, next.reviewId!, input.digest.sha256);
    expect(ledger.status(input).state).toBe('denied');
    expect(() => ledger.approve(input, reviewer, next.reviewId!, input.digest.sha256)).toThrow();
    const cancelled = ledger.propose(input, reviewer);
    ledger.cancel(input, reviewer, cancelled.reviewId!, input.digest.sha256);
    expect(ledger.status(input).state).toBe('retired');
  });
  it('retires disable/exclusion/removal/provider moves and refuses native witness changes', () => {
    const input = hookInput(); approve(input);
    expect(ledger.status({ ...input, enabled: false }).state).toBe('retired');
    approve(input); ledger.retirePlugin(input.pluginId);
    expect(ledger.status(input).state).toBe('retired');
    approve(input);
    expect(ledger.status(planHook({ ...input, target: { ...input.target, runtime: 'chat' } })).state).toBe('stale');
    const fresh = hookInput(); approve(fresh);
    expect(() => ledger.status({ ...fresh, current: () => { throw new Error('private-path'); } })).toThrow('host evidence changed');
  });
  it('refuses production tuples even after complete review and never enables Antigravity Windows', () => {
    const production = new PluginHookGovernance(), input = hookInput(), proposal = production.propose(input, reviewer);
    const reviewed = production.review(input, reviewer, proposal.reviewId!, input.digest.sha256);
    expect(reviewed.status.capability).toBe('unsupported');
    expect(() => production.approve(input, reviewer, proposal.reviewId!, input.digest.sha256)).toThrow('unsupported');
  });
  it('refuses any review that conceals executable text or lacks a complete supporting inventory', () => {
    const missing = planHook({ ...hookInput(), inventory: [] }), proposal = ledger.propose(missing, reviewer);
    expect(() => ledger.review(missing, reviewer, proposal.reviewId!, missing.digest.sha256)).toThrow('complete bundle');
    const original = hookInput();
    const concealed = planHook({ ...original, inventory: [...original.inventory, { path: 'data.json', content: '/Users/private/token', encoding: 'utf8' }] });
    const next = ledger.propose(concealed, reviewer);
    expect(() => ledger.review(concealed, reviewer, next.reviewId!, concealed.digest.sha256)).toThrow('conceal');
  });
  it('rejects queued late work and signals in-flight revocation without claiming process termination', async () => {
    const input = hookInput(), approved = approve(input);
    let finish: (() => void) | undefined;
    const pending = ledger.dispatch(input, async (signal, current, outcome) => {
      outcome('running');
      await new Promise<void>(resolve => { finish = resolve; });
      expect(signal.aborted).toBe(true); expect(current).toThrow('retired'); outcome('cancelled');
    });
    ledger.revoke(input, approved.reviewId!);
    expect(ledger.status(input).lastInvocation).toBe('cancellation_pending');
    await expect(ledger.dispatch(input, async () => {})).rejects.toThrow('no current admission');
    finish!(); await pending;
    expect(ledger.status(input).lastInvocation).toBe('cancelled');
  });
});
