/** Opt-in main-owned removal protocol. No native effect exists in this module. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DeleteResult, DurableAgentConfig } from '../../shared/types';

export interface OriginalPatchRemovalTarget {
  projectPath: string; agentId: string; createdAt: string; path: string;
  branch?: string; head: string; registration: string;
}
export type PatchRemovalOutcome = {
  state: 'observed' | 'already_absent' | 'refused' | 'partial';
  gone: boolean | null; effects: Array<'git' | 'folder'>; reason?: string; gitFailed?: boolean;
};
export interface PatchMembershipTarget { projectPath: string; agentIds: readonly string[] }
export interface PatchRemovalProgressReceipt {
  original: Readonly<OriginalPatchRemovalTarget>; removal?: PatchRemovalOutcome;
  membership: 'pending' | 'writes_acknowledged'; acknowledged: PatchMembershipTarget[];
  branch?: DeleteResult['branch'];
}
export interface PatchRemovalOptions {
  original: Readonly<OriginalPatchRemovalTarget>;
  /** Captured original authority/registration; never adopt a new pairing or registration here. */
  current(): void;
  /** Must be synchronous. Native adapters invoke this immediately before their actual effect. */
  beforeEffect(original: Readonly<OriginalPatchRemovalTarget>): void;
  /** Opt-in original branch/ref and metadata fence, distinct from a source path already observed gone. */
  beforeBranch?(original: Readonly<OriginalPatchRemovalTarget>): void;
  /** Metadata-only transition; permits later membership writes only for observed original removal. */
  observed(original: Readonly<OriginalPatchRemovalTarget>): void;
  /** Main-owned reviewed membership scope, including the intended cross-project helper rows. */
  beforeMembership?(original: Readonly<OriginalPatchRemovalTarget>, target: Readonly<PatchMembershipTarget>): void;
  /** Opt-in staged metadata commit. The main-owned adapter validates exact original rows and records disk/cache disposition. */
  commitMembership?(original: Readonly<OriginalPatchRemovalTarget>, target: Readonly<PatchMembershipTarget>, before: readonly DurableAgentConfig[], after: readonly DurableAgentConfig[]): Promise<void>;
  /** Main-private observation only. Never grants a new authority or invokes another effect. */
  report?(receipt: PatchRemovalProgressReceipt): void;
}
export interface PatchRemovalEffects {
  exists(original: Readonly<OriginalPatchRemovalTarget>): Promise<boolean>;
  gitRemove?(original: Readonly<OriginalPatchRemovalTarget>, immediatelyBeforeEffect: () => void): Promise<void>;
  removeFolder(original: Readonly<OriginalPatchRemovalTarget>, immediatelyBeforeEffect: () => void): Promise<void>;
}
export class PatchRemovalError extends Error {
  readonly telemetryName = 'PatchRemovalError';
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

/** Main-private progress survives post-removal awaits. Membership acknowledgements are not disk-durability receipts. */
export class PatchRemovalProgress {
  private receipt: PatchRemovalProgressReceipt;
  constructor(readonly options: PatchRemovalOptions) { this.receipt = { original: { ...options.original }, membership: 'pending', acknowledged: [] }; }
  snapshot(): PatchRemovalProgressReceipt { return structuredClone(this.receipt); }
  private report() { this.options.report?.(this.snapshot()); }
  removed(outcome: PatchRemovalOutcome) { this.receipt.removal = structuredClone(outcome); this.report(); }
  branch(outcome: DeleteResult['branch']) { this.receipt.branch = structuredClone(outcome); this.report(); }
  stillCurrent(target: PatchMembershipTarget): () => void {
    const intended = Object.freeze({ projectPath: target.projectPath, agentIds: Object.freeze([...target.agentIds]) });
    return () => {
      const removal = this.receipt.removal;
      if (removal?.state !== 'observed' || removal.gone !== true || !removal.effects.length) throw new Error('patch_membership_requires_observed_removal');
      this.options.current();
      if (!this.options.beforeMembership) throw new Error('patch_membership_scope_missing');
      this.options.beforeMembership(this.options.original, intended);
      this.options.current();
    };
  }
  checkRow(row: DurableAgentConfig | undefined) {
    const original = this.options.original;
    if (row && (row.id !== original.agentId || row.createdAt !== original.createdAt || row.worktreePath !== original.path || row.branch !== original.branch)) throw new Error('patch_membership_original_row_changed');
  }
  acknowledged(target: PatchMembershipTarget) {
    this.receipt.acknowledged.push(structuredClone(target)); this.report();
  }
  finished() { this.receipt.membership = 'writes_acknowledged'; this.report(); }
}

type Lookup = (projectPath: string, agent: DurableAgentConfig) => PatchRemovalOptions;
interface Scope { lookup: Lookup; active: boolean; current?: () => void }
const selected = new AsyncLocalStorage<Scope>();
/** Host-only context: no controller hook or unreviewed-helper fallback. Native integration requires its original admission fence. */
export function withPatchRemoval<T>(lookup: Lookup, run: () => T, current?: () => void): T {
  const scope: Scope = { lookup, current, active: true };
  try {
    const result = selected.run(scope, run);
    if (result && typeof (result as { then?: unknown }).then === 'function') return Promise.resolve(result).finally(() => { scope.active = false; }) as T;
    scope.active = false; return result;
  } catch (error) { scope.active = false; throw error; }
}
/** Captured before creation cancellation or any native effect; never adopts a later scope. */
export function patchRemovalAdmission(): (() => void) | undefined {
  const scope = selected.getStore(); if (!scope) return undefined;
  return () => { if (!scope.active || !scope.current) throw new Error('patch_native_admission_retired_or_missing'); scope.current(); };
}
export function selectedPatchRemoval(projectPath: string, agent: DurableAgentConfig): PatchRemovalOptions | undefined {
  const scope = selected.getStore(); if (!scope) return undefined;
  if (!scope.active) throw new Error('patch_native_admission_retired_or_missing');
  const options = scope.lookup(projectPath, agent);
  const original = options?.original;
  if (!original || original.projectPath !== projectPath || original.agentId !== agent.id || original.createdAt !== agent.createdAt
    || original.path !== agent.worktreePath || original.branch !== agent.branch || !/^[a-f0-9]{40}$/.test(original.head) || !/^[a-f0-9]{64}$/.test(original.registration)) {
    throw new PatchRemovalError({ state: 'refused', gone: false, effects: [], reason: 'original_registered_target_changed' });
  }
  const current = () => { if (!scope.active) throw new Error('patch_native_admission_retired_or_missing'); scope.current?.(); options.current(); };
  current(); return { original: Object.freeze({ ...original }), current,
    beforeEffect: options.beforeEffect.bind(options), observed: options.observed.bind(options),
    beforeBranch: options.beforeBranch?.bind(options),
    beforeMembership: options.beforeMembership?.bind(options), report: options.report?.bind(options),
    ...(options.commitMembership && { commitMembership: async (original, target, before, after) => {
      current(); await options.commitMembership!(original, target, before, after); current();
    } }) };
}
