/** Opt-in main-owned removal protocol. No native effect exists in this module. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DurableAgentConfig } from '../../shared/types';

export interface OriginalPatchRemovalTarget {
  projectPath: string; agentId: string; createdAt: string; path: string;
  branch?: string; head: string; registration: string;
}
export type PatchRemovalOutcome = {
  state: 'observed' | 'already_absent' | 'refused' | 'partial';
  gone: boolean | null; effects: Array<'git' | 'folder'>; reason?: string; gitFailed?: boolean;
};
export interface PatchRemovalOptions {
  original: Readonly<OriginalPatchRemovalTarget>;
  /** Captured original authority/registration; never adopt a new pairing or registration here. */
  current(): void;
  /** Must be synchronous. Native adapters invoke this immediately before their actual effect. */
  beforeEffect(original: Readonly<OriginalPatchRemovalTarget>): void;
  /** Metadata-only transition; permits later membership writes only for observed original removal. */
  observed(original: Readonly<OriginalPatchRemovalTarget>): void;
}
export interface PatchRemovalEffects {
  exists(original: Readonly<OriginalPatchRemovalTarget>): Promise<boolean>;
  gitRemove?(original: Readonly<OriginalPatchRemovalTarget>, immediatelyBeforeEffect: () => void): Promise<void>;
  removeFolder(original: Readonly<OriginalPatchRemovalTarget>, immediatelyBeforeEffect: () => void): Promise<void>;
}
export class PatchRemovalError extends Error {
  constructor(readonly outcome: PatchRemovalOutcome) { super(`patch_removal_${outcome.state}: ${outcome.reason ?? 'not_observed'}`); }
}
const reason = (error: unknown) => error instanceof Error ? error.message : 'removal_failed';

/** Awaited effect replies are observations, never evidence that a still-present target was removed. */
export async function removeOriginalPatchWorktree(options: PatchRemovalOptions, effects: PatchRemovalEffects): Promise<PatchRemovalOutcome> {
  const target = Object.freeze({ ...options.original });
  const dispatched: PatchRemovalOutcome['effects'] = [];
  let gone: boolean | null = null; let gitFailed = false;
  const outcome = (state: PatchRemovalOutcome['state'], error?: unknown): PatchRemovalOutcome => ({ state, gone, effects: [...dispatched],
    ...(error !== undefined && { reason: reason(error) }), ...(gitFailed && { gitFailed: true }) });
  const observe = async () => {
    options.current();
    const present = await effects.exists(target);
    gone = !present;
    options.current(); return present;
  };
  const run = async (kind: 'git' | 'folder', effect: NonNullable<PatchRemovalEffects['gitRemove']>) => {
    let fenced = false;
    await effect(target, () => {
      if (fenced) throw new Error('patch_native_effect_replay_refused');
      options.current(); options.beforeEffect(target); options.current();
      dispatched.push(kind); gone = null; fenced = true;
    });
    if (!fenced) { dispatched.push(kind); gone = null; throw new Error('patch_native_adapter_missing_fence'); }
  };
  const observed = () => {
    options.current();
    options.observed(target);
    options.current();
    return outcome('observed');
  };
  try {
    if (!await observe()) return outcome('already_absent');
    if (effects.gitRemove) {
      try { await run('git', effects.gitRemove); }
      catch (error) {
        // A thrown synchronous guard must stop the next effect. No fallback can adopt a new target.
        if (!dispatched.length) return outcome('refused', error);
        if (reason(error) === 'patch_native_adapter_missing_fence' || reason(error) === 'patch_native_effect_replay_refused') return outcome('partial', error);
        gitFailed = true;
      }
      if (!await observe()) return observed();
    }
    await run('folder', effects.removeFolder);
    if (await observe()) return outcome('partial', new Error('patch_target_still_present'));
    return observed();
  } catch (error) { return outcome(dispatched.length ? 'partial' : 'refused', error); }
}

type Lookup = (projectPath: string, agent: DurableAgentConfig) => PatchRemovalOptions;
const selected = new AsyncLocalStorage<Lookup>();
/** Host-only context: no controller-supplied hook, and no fallback for an unreviewed extra helper. */
export function withPatchRemoval<T>(lookup: Lookup, run: () => T): T { return selected.run(lookup, run); }
export function selectedPatchRemoval(projectPath: string, agent: DurableAgentConfig): PatchRemovalOptions | undefined {
  const lookup = selected.getStore(); if (!lookup) return undefined;
  const options = lookup(projectPath, agent);
  const original = options?.original;
  if (!original || original.projectPath !== projectPath || original.agentId !== agent.id || original.createdAt !== agent.createdAt
    || original.path !== agent.worktreePath || original.branch !== agent.branch || !/^[a-f0-9]{40}$/.test(original.head) || !/^[a-f0-9]{64}$/.test(original.registration)) {
    throw new PatchRemovalError({ state: 'refused', gone: false, effects: [], reason: 'original_registered_target_changed' });
  }
  options.current(); return { original: Object.freeze({ ...original }), current: options.current.bind(options),
    beforeEffect: options.beforeEffect.bind(options), observed: options.observed.bind(options) };
}
