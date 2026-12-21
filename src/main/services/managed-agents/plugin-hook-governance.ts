/** Boot-scoped host admission ledger. Neither grants nor confirmation tokens answer a review. */
import { randomUUID } from 'node:crypto';
import type { HookAssetPayload, SkillFile } from '../../../shared/asset-catalog-types';
import type { ExecutionPlanDigest } from '../../../shared/managed-agents-types';
import type { ManagedHookFinalPlan, ManagedHookReview, ManagedHookStatus, HookReviewState, HookInvocationOutcome } from '../../../shared/managed-hook-types';
import { isHookFinalPlan, HOOK_REMOTE_LIMITS } from '../../../shared/remote-managed-hooks';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { validatePayload } from '../asset-catalog/validation';
import { containsSecretToken, redactSecretValues } from '../../telemetry/diag-redaction';
import { hookCapability, nativeHookEvent, translateHookMatcher, type HookTupleEvidence } from '../../orchestrators/managed-hook-contract';
import { canonicalInventory, inventoryBytes, type ExecutionAdmissionBinding } from './execution-plan';
import { hookTimeout, hookScript, HOOK_RESOURCE_LIMITS } from './plugin-hook-runner';

export interface PluginHookInput {
  pluginId: string; constituentKey: string;
  finalPlan: ManagedHookFinalPlan;
  /** All selected source text from the canonical planner, held only on the host. */
  sourceTexts: readonly string[];
  digest: ExecutionPlanDigest; binding: ExecutionAdmissionBinding;
  target: { provider: string; runtime: string; platform: string };
  hook: HookAssetPayload; inventory: readonly SkillFile[];
  enabled: boolean; excluded: boolean;
  current(): void;
  executionCurrent(): void;
}
interface Admission {
  id: string; key: string; pluginId: string; target: string; digest: ExecutionPlanDigest; previousDigest: ExecutionPlanDigest | null; binding: string; memoryWitness: string;
  state: HookReviewState; reviewer: string; expires: number;
  current: (() => void) | null; last: HookInvocationOutcome;
  enabled: boolean; excluded: boolean; registered: boolean; generation: number; inflight: Set<AbortController>;
}
export class PluginHookGovernance {
  private readonly rows = new Map<string, Admission>();
  constructor(private readonly evidence: readonly HookTupleEvidence[] = [], private readonly now: () => number = Date.now) {}
  private eligible(input: PluginHookInput) {
    const tuple = hookCapability(input.hook, input.target, this.evidence);
    return tuple && tuple.adapterGeneration === input.binding.adapter && tuple.compositionGeneration === input.binding.composition ? tuple : null;
  }
  private key(input: PluginHookInput): string {
    return canonicalHash([input.binding.host, input.binding.project, input.binding.incarnation, input.pluginId, input.constituentKey]);
  }
  // An internal object-integrity witness, never an alternative plan/admission identity.
  private memory(input: PluginHookInput): string { return canonicalHash({ ...input, finalPlan: null, current: null, executionCurrent: null }); }
  private target(input: PluginHookInput): string { return canonicalHash([input.binding.host, input.binding.project, input.binding.incarnation]); }
  private retire(row: Admission, state: HookReviewState): void {
    row.state = state; row.current = null; row.registered = false; row.generation++;
    for (const control of row.inflight) control.abort();
    if (row.inflight.size) row.last = 'cancellation_pending';
  }
  private reconcile(input: PluginHookInput): Admission | undefined {
    const row = this.rows.get(this.key(input));
    try { input.current(); }
    catch { // telemetry-exempt: native evidence can contain private paths/credentials
      if (row) this.retire(row, 'stale');
      throw new Error('Hook host evidence changed. Review again.');
    }
    if (!row) return undefined;
    if (row.enabled && !input.enabled || !row.excluded && input.excluded) this.retire(row, 'retired');
    if (['proposed', 'reviewed'].includes(row.state) && row.expires <= this.now()) this.retire(row, 'expired');
    if (['proposed', 'reviewed', 'approved'].includes(row.state)) {
      if (row.digest.sha256 !== input.digest.sha256 || row.binding !== canonicalHash(input.binding) || row.memoryWitness !== this.memory(input)) this.retire(row, 'stale');
      else row.current = input.current;
    }
    return row;
  }
  status(input: PluginHookInput): ManagedHookStatus {
    const row = this.reconcile(input), eligible = !!this.eligible(input);
    return { pluginId: input.pluginId, constituentKey: input.constituentKey, executionPlanDigest: input.digest,
      state: row?.state ?? 'unapproved', registration: row && ['retired', 'revoked', 'stale'].includes(row.state) ? 'retired' : row?.registered ? 'registered' : 'not_registered',
      lastInvocation: row?.last ?? 'never', capability: eligible ? 'eligible' : 'unsupported',
      reason: eligible ? 'needs_you_exact_plan' : 'provider_confinement_evidence_unavailable', reviewId: row?.id ?? null,
      expiresAt: row && ['proposed', 'reviewed'].includes(row.state) ? row.expires : null };
  }
  propose(input: PluginHookInput, reviewer: string): ManagedHookStatus {
    const existing = this.reconcile(input);
    // Identical re-import never resurrects a revoked/denied/retired receipt; an existing exact admission survives.
    if (existing?.state === 'approved') return this.status(input);
    if (this.rows.size >= 64 && !existing) {
      for (const [key, row] of this.rows) if (!row.inflight.size && !['approved', 'reviewed', 'proposed'].includes(row.state)) this.rows.delete(key);
      if (this.rows.size >= 64) throw new Error('Hook review capacity is unavailable.');
    }
    if (existing) this.retire(existing, 'retired');
    this.rows.set(this.key(input), { id: randomUUID(), key: this.key(input), pluginId: input.pluginId, target: this.target(input),
      digest: input.digest, previousDigest: existing?.digest ?? null, binding: canonicalHash(input.binding), memoryWitness: this.memory(input), state: 'proposed', reviewer,
      expires: this.now() + 10 * 60 * 1000, current: input.current, last: 'never', enabled: input.enabled, excluded: input.excluded, registered: false, generation: 1, inflight: new Set() });
    return this.status(input);
  }
  private pinned(input: PluginHookInput, reviewer: string, id: string, digest: string): Admission {
    const row = this.reconcile(input);
    if (!row || row.id !== id || row.reviewer !== reviewer || row.digest.sha256 !== digest || digest !== input.digest.sha256
      || row.binding !== canonicalHash(input.binding) || !['proposed', 'reviewed', 'approved'].includes(row.state)) throw new Error('Hook review is stale, expired or cancelled.');
    return row;
  }
  review(input: PluginHookInput, reviewer: string, id: string, digest: string): ManagedHookReview {
    const row = this.pinned(input, reviewer, id, digest);
    if (row.state === 'approved') throw new Error('Hook is already approved; revoke before requesting a new review.');
    if (!isHookFinalPlan(input.finalPlan) || input.finalPlan.digestContext.proposed.sha256 !== input.digest.sha256
      || input.finalPlan.target.provider !== input.target.provider || input.finalPlan.target.runtime !== input.target.runtime
      || input.finalPlan.target.platform !== input.target.platform) throw new Error('Complete final hook execution plan is unavailable. Preview again.');
    const inventory = canonicalInventory(input.inventory);
    for (const script of input.hook.files) {
      const member = inventory.find(file => file.path === script.path);
      if (!member || member.bytes !== inventoryBytes(script).toString('base64') || member.executable !== (script.executable === true)) {
        throw new Error('Hook supporting content differs from its complete bundle inventory.');
      }
    }
    const hook = input.hook;
    const visible = [hook.command ?? '', ...(hook.args ?? []), hook.matcher?.pattern ?? '', hook.matcher?.dialect ?? '',
      hook.sourceEvent, ...(hook.envVars ?? []), ...input.inventory.flatMap(file => [file.path, inventoryBytes(file).toString('utf8')])];
    // Scan raw source values, not digest-bearing DTOs or host-generated contracts/metadata.
    if ([...visible, ...input.sourceTexts].some(text => containsSecretToken(text) || redactSecretValues(text) !== text)
      || visible.some(text => /\/(?:Users|home|private|var|tmp)\/|[A-Za-z]:[\\/]|file:\/\//.test(text))) {
      throw new Error('Hook review would conceal execution-relevant content. Clean and re-import the bundle.');
    }
    if (!validatePayload('hook', input.hook).ok) throw new Error('Hook content cannot be reviewed safely. Clean and re-import the bundle.');
    // No truncation: a large review uses the bounded content channel and must display the complete payload.
    const tuple = this.eligible(input);
    const review: ManagedHookReview = {
      finalPlan: { ...structuredClone(input.finalPlan), digestContext: { previous: row.previousDigest, proposed: input.digest } },
      status: this.status(input), event: hook.event, cadence: hook.event,
      matcher: hook.matcher ?? { language: 'all' },
      projectedMatcher: tuple ? translateHookMatcher(hook.matcher, hook.sourceContract, tuple.toolDialect, tuple.toolIdentityMap) : null, nativeMapping: nativeHookEvent(input.target.provider, hook.event),
      sourceContract: hook.sourceContract, projectedInput: tuple?.inputContract ?? 'unsupported', projectedOutput: tuple?.outputContract ?? 'unsupported',
      command: hook.command ?? '', args: hook.args ?? [], interpreter: hook.command ?? 'unsupported',
      timeoutSeconds: hookTimeout(hook), asynchronous: hook.async === true, failure: 'deny', cwd: hook.cwdPolicy ?? 'bundle-root',
      envNames: hook.envVars ?? [], writableBindings: [], restrictions: ['private immutable bundle', 'no ambient environment',
        'host mandatory checks first', 'no callback credentials', 'no shell expansion', 'snapshot read-only', 'network denied',
        `stdin/stdout/stderr ${HOOK_RESOURCE_LIMITS.stdinBytes} bytes each`, 'verified native process/memory/time caps required'],
      files: input.inventory.map((file, index) => ({ ...file, encoding: file.encoding ?? 'utf8', executable: file.executable === true, sha256: inventory[index].sha256 })),
    };
    if (Buffer.byteLength(JSON.stringify(review), 'utf8') > HOOK_REMOTE_LIMITS.reviewBytes) throw new Error('Complete hook review exceeds the content limit.');
    row.state = 'reviewed'; review.status = this.status(input); return review;
  }
  approve(input: PluginHookInput, reviewer: string, id: string, digest: string): ManagedHookStatus {
    const row = this.pinned(input, reviewer, id, digest);
    if (row.state !== 'reviewed' || !input.enabled || input.excluded || !this.eligible(input)) throw new Error('Hook execution tuple is unsupported or not completely reviewed.');
    hookScript(input.hook); hookTimeout(input.hook);
    this.matcher(input);
    input.current(); input.executionCurrent(); row.current = input.current; row.state = 'approved';
    return this.status(input);
  }
  deny(input: PluginHookInput, reviewer: string, id: string, digest: string): ManagedHookStatus {
    this.retire(this.pinned(input, reviewer, id, digest), 'denied'); return this.status(input);
  }
  revoke(input: PluginHookInput, id: string): ManagedHookStatus {
    const row = this.reconcile(input);
    if (!row || row.id !== id) throw new Error('Hook review changed. Read status again.');
    this.retire(row, 'revoked'); return this.status(input);
  }
  cancel(input: PluginHookInput, reviewer: string, id: string, digest: string): ManagedHookStatus {
    this.retire(this.pinned(input, reviewer, id, digest), 'retired'); return this.status(input);
  }
  matcher(input: PluginHookInput) {
    const tuple = this.eligible(input);
    if (!tuple) throw new Error('Hook matcher contract is unsupported.');
    return translateHookMatcher(input.hook.matcher, input.hook.sourceContract, tuple.toolDialect, tuple.toolIdentityMap);
  }
  assertAdmitted(input: PluginHookInput): void {
    input.executionCurrent();
    const row = this.reconcile(input);
    if (!row || row.state !== 'approved' || !this.eligible(input)) throw new Error('Hook has no current admission.');
  }
  registered(input: PluginHookInput): void { this.assertAdmitted(input); this.rows.get(this.key(input))!.registered = true; }
  retireInput(input: PluginHookInput): void { const row = this.rows.get(this.key(input)); if (row) this.retire(row, 'retired'); }
  async dispatch<T>(input: PluginHookInput, run: (signal: AbortSignal, current: () => void, outcome: (value: HookInvocationOutcome) => void) => Promise<T>): Promise<T> {
    const row = this.reconcile(input);
    if (!row || row.state !== 'approved' || !this.eligible(input)) throw new Error('Hook has no current admission.');
    const generation = row.generation, controller = new AbortController();
    const current = () => {
      const reconciled = this.reconcile(input);
      if (controller.signal.aborted || row.state !== 'approved' || row.generation !== generation || reconciled !== row) throw new Error('Hook execution generation is retired.');
      input.current(); input.executionCurrent();
    };
    row.inflight.add(controller); row.last = 'queued';
    try { current(); return await run(controller.signal, current, value => { row.last = value; }); }
    finally { row.inflight.delete(controller); }
  }
  retirePlugin(pluginId?: string): void { for (const row of this.rows.values()) if (!pluginId || row.pluginId === pluginId) this.retire(row, 'retired'); }
  retireTarget(target: Pick<ExecutionAdmissionBinding, 'host' | 'project' | 'incarnation'>): void {
    const key = canonicalHash([target.host, target.project, target.incarnation]);
    for (const row of this.rows.values()) if (row.target === key) this.retire(row, 'retired');
  }
}
