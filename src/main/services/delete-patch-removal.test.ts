/** Protocol/effect ordering only. No Git, filesystem deletion or native runtime executes. */
import { beforeEach, expect, it, vi } from 'vitest';
import { removeOriginalPatchWorktree, selectedPatchRemoval, withPatchRemoval, type OriginalPatchRemovalTarget, type PatchRemovalOptions, type PatchRemovalEffects } from './delete-patch-removal';
const target: OriginalPatchRemovalTarget = { projectPath: '/registered', agentId: 'a', createdAt: 'original', path: '/registered-worktree', branch: 'a/standby', head: 'a'.repeat(40), registration: 'b'.repeat(64) };
let present: boolean, authority: boolean, drift: boolean, calls: string[];
let options: PatchRemovalOptions, effects: PatchRemovalEffects;
beforeEach(() => {
  present = true; authority = true; drift = false; calls = [];
  options = { original: { ...target }, current: () => { if (!authority) throw new Error('original_authority_retired'); },
    beforeEffect: actual => { expect(actual).toEqual(target); calls.push('fence'); if (drift) throw new Error('original_source_changed'); },
    observed: actual => { expect(actual).toEqual(target); calls.push('observed'); } };
  effects = { exists: async () => { calls.push(`exists:${present}`); return present; },
    gitRemove: async (actual, before) => { expect(actual).toEqual(target); before(); calls.push('git'); present = false; },
    removeFolder: async (actual, before) => { expect(actual).toEqual(target); before(); calls.push('folder'); present = false; } };
});
it('allows observed transition only after final fence, effect and actual absence observation', async () => {
  expect(await removeOriginalPatchWorktree(options, effects)).toEqual({ state: 'observed', gone: true, effects: ['git'] });
  expect(calls).toEqual(['exists:true', 'fence', 'git', 'exists:false', 'observed']);
});
it('runs a fresh synchronous original fence immediately before fallback removal', async () => {
  effects.gitRemove = async (_actual, before) => { before(); calls.push('git'); throw new Error('injected unchanged Git failure'); };
  expect(await removeOriginalPatchWorktree(options, effects)).toEqual({ state: 'observed', gone: true, effects: ['git', 'folder'], gitFailed: true });
  expect(calls).toEqual(['exists:true', 'fence', 'git', 'exists:true', 'fence', 'folder', 'exists:false', 'observed']);
});
it('reports already absent without admitting an effect or observed transition', async () => {
  present = false;
  expect(await removeOriginalPatchWorktree(options, effects)).toEqual({ state: 'already_absent', gone: true, effects: [] });
  expect(calls).toEqual(['exists:false']);
});
it.each(['source', 'authority'] as const)('refuses original %s drift during final admission before any effect', async kind => {
  effects.exists = async () => { if (kind === 'source') drift = true; else authority = false; return true; };
  const result = await removeOriginalPatchWorktree(options, effects);
  expect(result.state).toBe('refused'); expect(result.effects).toEqual([]); expect(calls).not.toContain('git'); expect(calls).not.toContain('folder'); expect(calls).not.toContain('observed');
});
it('a refusal after a dispatched Git effect stops fallback and retains truthful partial state', async () => {
  effects.gitRemove = async (_actual, before) => { before(); calls.push('git'); drift = true; throw new Error('injected partial Git failure'); };
  const result = await removeOriginalPatchWorktree(options, effects);
  expect(result).toMatchObject({ state: 'partial', gone: false, effects: ['git'], reason: 'original_source_changed', gitFailed: true });
  expect(calls).not.toContain('folder'); expect(calls).not.toContain('observed');
});
it('a resolved native reply is not removal evidence while the original path remains', async () => {
  effects.gitRemove = undefined;
  effects.removeFolder = async (_actual, before) => { before(); calls.push('folder'); };
  expect(await removeOriginalPatchWorktree(options, effects)).toMatchObject({ state: 'partial', gone: false, effects: ['folder'], reason: 'patch_target_still_present' });
  expect(calls).not.toContain('observed');
});
it('authority loss after a dispatched effect withholds observed transition and later membership permission', async () => {
  effects.gitRemove = async (_actual, before) => { before(); calls.push('git'); present = false; authority = false; };
  expect(await removeOriginalPatchWorktree(options, effects)).toMatchObject({ state: 'partial', gone: null, effects: ['git'], reason: 'original_authority_retired' });
  expect(calls).not.toContain('observed'); expect(calls).not.toContain('folder');
});
it('can observe a removed original target even after Git reports failure, without another removal', async () => {
  effects.gitRemove = async (_actual, before) => { before(); calls.push('git'); present = false; throw new Error('late Git failure'); };
  expect(await removeOriginalPatchWorktree(options, effects)).toMatchObject({ state: 'observed', gone: true, effects: ['git'], gitFailed: true });
  expect(calls).not.toContain('folder');
});
it('keeps no-context local calls unchanged and rejects unreviewed or replaced opt-in targets', () => {
  const agent = { id: target.agentId, name: 'Preserved name', createdAt: target.createdAt, worktreePath: target.path, branch: target.branch, color: 'blue' };
  expect(selectedPatchRemoval(target.projectPath, agent)).toBeUndefined();
  const lookup = vi.fn(() => options);
  withPatchRemoval(lookup, () => {
    expect(selectedPatchRemoval(target.projectPath, agent)?.original).toEqual(target);
    expect(() => selectedPatchRemoval(target.projectPath, { ...agent, createdAt: 'replacement' })).toThrow('original_registered_target_changed');
    expect(() => selectedPatchRemoval('/other', agent)).toThrow('original_registered_target_changed');
  });
  expect(selectedPatchRemoval(target.projectPath, agent)).toBeUndefined();
});
it('does not proceed to fallback when an adapter omits the required publication fence', async () => {
  effects.gitRemove = async () => { calls.push('invalid-adapter'); };
  expect(await removeOriginalPatchWorktree(options, effects)).toMatchObject({ state: 'partial', gone: null, effects: ['git'], reason: 'patch_native_adapter_missing_fence' });
  expect(calls).not.toContain('folder'); expect(calls).not.toContain('observed');
});
it('never admits a second effect through the same native adapter callback', async () => {
  effects.gitRemove = async (_actual, before) => { before(); calls.push('git'); before(); };
  expect(await removeOriginalPatchWorktree(options, effects)).toMatchObject({ state: 'partial', effects: ['git'], reason: 'patch_native_effect_replay_refused' });
  expect(calls.filter(call => call === 'git')).toHaveLength(1); expect(calls).not.toContain('folder');
});
it('never revives an original captured native callback in a later identical scope', async () => {
  let original: PatchRemovalOptions | undefined;
  const agent = { id: target.agentId, name: 'Original', createdAt: target.createdAt, worktreePath: target.path, branch: target.branch, color: 'blue' };
  await withPatchRemoval(() => options, async () => { original = selectedPatchRemoval(target.projectPath, agent); }, () => {});
  expect(() => original!.current()).toThrow('patch_native_admission_retired_or_missing');
  await withPatchRemoval(() => options, async () => {
    expect(() => selectedPatchRemoval(target.projectPath, agent)!.current()).not.toThrow();
    expect(() => original!.current()).toThrow('patch_native_admission_retired_or_missing');
  }, () => {});
});
