import {
  FAILOVER_COOLDOWN_MINUTES, FAILOVER_HEADROOM_PERCENT,
  type ActionStepResult, type FailoverProviderStep,
} from '../../../shared/actions';
import { accessLevelsFor, type AccessLevel } from '../../../shared/agent-access';
import type { OrchestratorId } from '../../../shared/types';
import type { FailoverLedger, StepContext } from './engine-ports';

export const PENDING_FAILOVER_INTERACTION = 'Waiting on a pending permission or question; skipping automatic failover.';

export interface FailoverTarget {
  id: string;
  label: string;
  provider: OrchestratorId;
  access: AccessLevel;
  running: boolean;
  refusal?: string;
}

type Refusal = { code: string; detail: string };
type Attempt = { provider: OrchestratorId; reason: string };
export type FailoverPlan<T extends FailoverTarget> =
  | { targets: T[]; attempts: Attempt[]; refusal: Refusal }
  | { targets: T[]; attempts: Attempt[]; provider: OrchestratorId };

export interface FailoverDeps<T extends FailoverTarget> {
  now(): number;
  targets(step: FailoverProviderStep): Promise<T[] | Refusal>;
  candidateRefusal(provider: OrchestratorId, targets: T[], headroom: number, now: number): Promise<string | null>;
  /** What could not be checked about an accepted provider, for the preview. */
  candidateNote?(provider: OrchestratorId, now: number): string | undefined;
  migrate(plan: Extract<FailoverPlan<T>, { provider: OrchestratorId }>, step: FailoverProviderStep, ctx: StepContext): Promise<string>;
  audit(step: FailoverProviderStep, ctx: StepContext, plan: FailoverPlan<T> | undefined, failure: Refusal | undefined): Promise<void>;
}

export const failoverLedgerKey = (id: string) => `agent:${id}`;

export async function planFailover<T extends FailoverTarget>(step: FailoverProviderStep, ledger: FailoverLedger | undefined, deps: FailoverDeps<T>): Promise<FailoverPlan<T>> {
  const attempts: Attempt[] = [];
  const refuse = (code: string, detail: string, targets: T[] = []): FailoverPlan<T> => ({ targets, attempts, refusal: { code, detail } });
  if (step.allowLossyHandoff !== true) return refuse('lossy_opt_in', 'Provider failover requires explicit lossy summary handoff opt-in.');
  const targets = await deps.targets(step);
  if (!Array.isArray(targets)) return refuse(targets.code, targets.detail);
  const unsafe = targets.find((target) => target.refusal);
  if (unsafe?.refusal) return refuse('target_unsafe', `${unsafe.label}: ${unsafe.refusal}`, targets);
  const now = deps.now();
  const cooldownMs = (step.cooldownMinutes ?? FAILOVER_COOLDOWN_MINUTES) * 60_000;
  const entries = targets.map((target) => ledger?.get(failoverLedgerKey(target.id)));
  if (entries.some((value) => value && now - value.lastFailoverAt < cooldownMs)) {
    return refuse('target_cooldown', 'A target recently failed over and is still in its failover cooldown.', targets);
  }
  const headroom = step.minTargetHeadroomPercent ?? FAILOVER_HEADROOM_PERCENT;
  for (const provider of step.fallbackProviders) {
    const reason = targets.some((target) => target.provider === provider) ? 'already in use by a target'
      : entries.some((entry) => entry?.recentProviders.some((recent) => recent.provider === provider && now - recent.at < 2 * cooldownMs)) ? 'recently switched away from'
        : targets.some((target) => !accessLevelsFor(provider, 'chat').includes(target.access)) ? 'cannot preserve the target’s Access level'
          : await deps.candidateRefusal(provider, targets, headroom, now);
    if (!reason) return { targets, attempts, provider };
    attempts.push({ provider, reason });
  }
  return refuse('no_candidate', 'No fallback provider passed the safety checks.', targets);
}

export async function runFailover<T extends FailoverTarget>(
  step: FailoverProviderStep, ctx: StepContext, deps: FailoverDeps<T>, dryRun: boolean,
): Promise<ActionStepResult> {
  let plan: FailoverPlan<T> | undefined;
  let failure: Refusal | undefined;
  let detail: string;
  try {
    plan = await planFailover(step, ctx.failoverLedger, deps);
    if ('refusal' in plan) {
      failure = plan.refusal;
      detail = failure.detail;
    } else if (dryRun) {
      const targets = plan.targets.map((target) => `${target.label} from ${target.provider}`).join(', ');
      const note = deps.candidateNote?.(plan.provider, deps.now());
      detail = `Would move ${targets} to ${plan.provider} using a lossy summary handoff. ${plan.targets.some((target) => target.running) ? 'Running targets would restart.' : 'Sleeping targets would stay asleep.'}${note ? ` ${plan.provider}: ${note}.` : ''}`;
    } else {
      detail = await deps.migrate(plan, step, ctx);
    }
  } catch (error) {
    // telemetry-exempt: execution audits below and preview returns the reason without writing
    detail = error instanceof Error ? error.message : 'Provider failover could not be completed.';
    failure = { code: 'failover_failed', detail };
  }
  if (!dryRun) await deps.audit(step, ctx, plan, failure);
  const skipped = plan?.attempts.map(({ provider, reason }) => `${provider}: ${reason}`).join('; ');
  return {
    kind: step.kind, outcome: failure ? 'failed' : 'done', detail: skipped ? `${detail} Skipped ${skipped}.` : detail,
    ...(dryRun && plan && { preview: { candidatesSkipped: plan.attempts, ...('provider' in plan && { selectedProvider: plan.provider }) } }),
  };
}
