import { beforeEach, describe, expect, it } from 'vitest';
import { PluginHookGovernance } from './plugin-hook-governance';
import type { ExecutionAdmissionBinding } from './execution-plan';
import { hookInput, planHook, twoPluginHookInput, TEST_HOOK_EVIDENCE } from './__fixtures__/plugin-hooks';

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
  it('keeps approval separate from successful registration and reports retirement', () => {
    const input = hookInput();
    expect(ledger.status(input).registration).toBe('not_registered');
    expect(() => ledger.registered(input)).toThrow('no current admission');
    expect(approve(input)).toMatchObject({ state: 'approved', registration: 'not_registered' });
    ledger.registered(input);
    expect(ledger.status(input)).toMatchObject({ state: 'approved', registration: 'registered' });
    ledger.retireInput(input);
    expect(ledger.status(input)).toMatchObject({ state: 'retired', registration: 'retired' });
    expect(() => ledger.registered(input)).toThrow('no current admission');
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
  it('reviews complete final-plan changes outside this hook with old/new digest context and no host material', () => {
    const hook = hookInput(), block = { id: 'standalone', name: 'Instructions', builtin: false, revision: 1, content: 'First instruction /Users/private/standalone-source' };
    const first = planHook(hook, [block]), proposal = ledger.propose(first, reviewer);
    const before = ledger.review(first, reviewer, proposal.reviewId!, first.digest.sha256);
    const changed = planHook(hook, [{ ...block, revision: 2, content: 'Changed standalone instruction' }]), next = ledger.propose(changed, reviewer);
    const after = ledger.review(changed, reviewer, next.reviewId!, changed.digest.sha256);
    expect(after.files).toEqual(before.files);
    expect(changed.digest).not.toEqual(first.digest);
    expect(after.finalPlan.projection.instructions.sha256).not.toBe(before.finalPlan.projection.instructions.sha256);
    expect(after.finalPlan.projection.instructions.order[0].revision).toBe(2);
    expect(after.finalPlan.digestContext).toEqual({ previous: first.digest, proposed: changed.digest });
    expect(before.finalPlan.digestContext.previous).toBeNull();
    expect(after.finalPlan.target).toMatchObject(changed.target);
    expect(after.finalPlan.provenance[0].format).toBe('clubhouse');
    expect(after.finalPlan.selections).toEqual([{ id: hook.pluginId, enabled: true, excludedConstituents: [] }]);
    expect(after.finalPlan.projection.handlerOrder[0].constituentKey).toBe(hook.constituentKey);
    expect(after.finalPlan.protectedComposition.mandatoryFirst).toBe(true);
    expect(after.finalPlan.nativeIsolation.strategy).toBe('isolate-or-refuse');
    for (const hidden of ['/Users/private', hook.binding.runner, hook.binding.externalBindingsGeneration, 'admissionBinding', 'callbackChannel', 'sourceKey']) {
      expect(JSON.stringify(before.finalPlan)).not.toContain(hidden);
      expect(JSON.stringify(after.finalPlan)).not.toContain(hidden);
    }
  });
  it('returns the changed second selected plugin while keeping the reviewed hook unchanged', () => {
    const first = twoPluginHookInput('First companion rule'), proposal = ledger.propose(first, reviewer);
    const before = ledger.review(first, reviewer, proposal.reviewId!, first.digest.sha256);
    const changed = twoPluginHookInput('Changed companion rule'), next = ledger.propose(changed, reviewer);
    const after = ledger.review(changed, reviewer, next.reviewId!, changed.digest.sha256);
    expect(changed.binding).toEqual(first.binding);
    expect(changed.target).toEqual(first.target);
    expect(changed.hook).toEqual(first.hook);
    expect(changed.inventory).toEqual(first.inventory);
    expect(after.files).toEqual(before.files);
    expect(after.finalPlan.selections).toEqual(before.finalPlan.selections);
    expect(after.finalPlan.plugins.map(plugin => plugin.id)).toEqual(['plugin', 'companion']);
    expect(after.finalPlan.plugins[0]).toEqual(before.finalPlan.plugins[0]);
    expect(after.finalPlan.provenance[0]).toEqual(before.finalPlan.provenance[0]);
    expect(changed.digest).not.toEqual(first.digest);
    expect(after.status.executionPlanDigest).toEqual(changed.digest);
    expect(after.finalPlan.plugins[1].inventory).not.toEqual(before.finalPlan.plugins[1].inventory);
    expect(after.finalPlan.plugins[1].constituents).not.toEqual(before.finalPlan.plugins[1].constituents);
    expect(after.finalPlan.projection.instructions.sha256).not.toBe(before.finalPlan.projection.instructions.sha256);
    expect(after.finalPlan.digestContext).toEqual({ previous: first.digest, proposed: changed.digest });
  });
  it('refuses final-plan records that contain private bindings or host paths', () => {
    const original = hookInput();
    const hidden = { ...original, finalPlan: { ...original.finalPlan, admissionBinding: original.binding } };
    const proposal = ledger.propose(hidden, reviewer);
    expect(() => ledger.review(hidden, reviewer, proposal.reviewId!, hidden.digest.sha256)).toThrow('Complete final');
    const path = { ...original, finalPlan: { ...original.finalPlan, projection: { ...original.finalPlan.projection,
      instructions: { ...original.finalPlan.projection.instructions, destination: '/Users/private/instructions' } } } };
    const next = ledger.propose(path, reviewer);
    expect(() => ledger.review(path, reviewer, next.reviewId!, path.digest.sha256)).toThrow('Complete final');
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
  it('accepts generated SHA-256 identities without scanning serialized review metadata', () => {
    const input = hookInput(), proposed = ledger.propose(input, reviewer);
    const review = ledger.review(input, reviewer, proposed.reviewId!, input.digest.sha256);
    expect(review.status.executionPlanDigest.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(review.finalPlan.provenance[0].manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(review.finalPlan.projection.handlerOrder[0].commandSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(review.files.every(file => /^[a-f0-9]{64}$/.test(file.sha256))).toBe(true);
    expect(review.finalPlan.protectedComposition.callbackCredentials).toBe('host-only');
    expect(JSON.stringify(review)).not.toContain('sourceTexts');
  });
  it.each(['command', 'args', 'matcher', 'envNames', 'script', 'support', 'base64-support', 'standalone', 'companion', 'provenance'] as const)(
    'refuses a real token in untrusted %s text before producing a review', field => {
      const original = hookInput(), token = 'ghp_' + 'A'.repeat(36);
      let input = original;
      if (field === 'command') input = planHook({ ...original, hook: { ...original.hook, command: token } });
      if (field === 'args') input = planHook({ ...original, hook: { ...original.hook, args: ['guard.js', token] } });
      if (field === 'matcher') input = planHook({ ...original, hook: { ...original.hook, matcher: { language: 'exact', pattern: token } } });
      if (field === 'envNames') input = planHook({ ...original, hook: { ...original.hook, envVars: [token] } });
      if (field === 'script') {
        const files = [{ ...original.hook.files[0], content: `console.log('${token}');` }];
        input = planHook({ ...original, hook: { ...original.hook, files }, inventory: [...files, original.inventory[1]] });
      }
      if (field === 'support' || field === 'base64-support') input = planHook({ ...original,
        inventory: [...original.inventory, { path: 'support/extra.txt', content: field === 'support' ? token : Buffer.from(token).toString('base64'),
          encoding: field === 'support' ? 'utf8' : 'base64' }] });
      if (field === 'standalone') input = planHook(original, [{ id: 'private-block', name: 'Instructions', builtin: false, revision: 1, content: token }]);
      if (field === 'companion') input = twoPluginHookInput(token);
      if (field === 'provenance') input = planHook(original, [], [], { repositoryUrl: `https://example.test/${token}` });
      const proposed = ledger.propose(input, reviewer);
      expect(() => ledger.review(input, reviewer, proposed.reviewId!, input.digest.sha256)).toThrow('Hook review would conceal execution-relevant content');
      expect(ledger.status(input).state).toBe('proposed');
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
