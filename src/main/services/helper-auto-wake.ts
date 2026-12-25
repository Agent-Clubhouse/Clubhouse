/** Choosing again when a helper started by Smart routing wakes. */
import { errorText } from '../../shared/error-text';
import { type HelperAutoView, type HelperRouting, isHelperDifficulty } from '../../shared/helper-routing';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';
import type { DurableAgentConfig } from '../../shared/types';
import type { OrchestratorId } from '../orchestrators';
import { decideAutoPlan } from './helper-auto-decision';
import { commitAutoDecision, settleAutoDecision } from './helper-auto-state';
import type { AutoLoad } from './helper-decision-record';
import { normalizeRoutedModel } from './helper-routing-cells';
import { planHelperStart } from './helper-start-plan';
import { AUTO_CLI, autoOffRefusal } from './helper-start-request';

export interface AutoHelperWakeBeforeCommit {
  provider: OrchestratorId;
  model?: string;
  effort?: string;
  cliChanged: boolean;
  routing: HelperRouting;
}

export type AutoHelperWakeBeforeCommitResult = { ok: true } | { ok: false; reason: string; detail?: string };

export type AutoHelperWakeResult =
  | { action: 'skip' }
  | { action: 'stay' }
  | ({ action: 'rerouted'; decision?: HelperDecisionRecord } & AutoHelperWakeBeforeCommit)
  | { action: 'fallback'; reason: string; detail?: string };

export interface AutoHelperWakeRequest {
  helper: DurableAgentConfig;
  /** Project path where Auto checks CLIs (target project for cross-project / project-targeted helpers). */
  projectPath: string;
  /** Reads whether Auto is currently enabled for this helper's orchestrator and project. */
  readAuto: () => Promise<HelperAutoView>;
  /** Reads current helper load (excluding the waking helper itself). */
  getLoad: () => Promise<Record<string, AutoLoad>>;
  /** Serializes the decision under the same start lock used by start_helper. */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  orchestratorCli?: string;
  /** Runs inside the lock before committing the reservation; returning ok:false or throwing falls back cleanly. */
  beforeCommit?: (next: AutoHelperWakeBeforeCommit) => Promise<AutoHelperWakeBeforeCommitResult>;
  now?: number;
}

/**
 * Re-run Smart routing ("auto") when waking a sleeping Auto-routed helper,
 * reusing the exact same planHelperStart + decideAutoPlan policy as start.
 *
 * Non-auto helpers (explicit, preset, or unrouted) short-circuit immediately
 * with `{ action: 'skip' }`. Any routing refusal or failure returns
 * `{ action: 'fallback' }` so the caller keeps the saved choice and never
 * fails the wake because re-routing failed. Never throws.
 */
export async function evaluateAutoHelperWake(request: AutoHelperWakeRequest): Promise<AutoHelperWakeResult> {
  const { helper } = request;
  if (helper.routing?.mode !== 'auto') return { action: 'skip' };
  const fallback = (reason: string, detail?: string): AutoHelperWakeResult => ({ action: 'fallback', reason, detail });

  try {
    const difficulty = helper.routing?.requested?.difficulty ?? helper.routing?.resolved?.difficulty;
    if (!isHelperDifficulty(difficulty)) return fallback('missing_difficulty', 'Saved Auto routing has no valid difficulty.');
    const taskProfile = helper.routing?.taskProfile;
    const auto = await request.readAuto();
    const planned = await planHelperStart({
      cli: AUTO_CLI,
      difficulty,
      ...(taskProfile && { taskProfile }),
      projectPath: request.projectPath,
      orchestratorCli: request.orchestratorCli,
      auto,
    });
    if (planned.ok === false) return fallback(planned.code, planned.message);
    if (!planned.plan?.pendingAuto) return fallback('no_pending_auto', 'Auto planning produced no pending candidates.');
    const pendingPlan = planned.plan;

    return await request.withLock(async (): Promise<AutoHelperWakeResult> => {
      const still = await request.readAuto();
      if (!still.effective) {
        const off = autoOffRefusal(still);
        return fallback(off.code, off.message);
      }
      const load = await request.getLoad();
      const decisionNow = request.now ?? Date.now();
      const decided = decideAutoPlan(pendingPlan, load, decisionNow);
      if (decided.ok === false) return fallback(decided.code, decided.message);
      if (!decided.plan?.provider) return fallback('no_candidate', 'Auto chose no provider.');

      const decisionId = decided.plan.decision?.decisionId;
      const nextProvider = decided.plan.provider as OrchestratorId;
      const nextModel = normalizeRoutedModel(decided.plan.model);
      const nextEffort = decided.plan.effort || undefined;
      const currentProvider = helper.orchestrator ?? helper.routing?.resolved?.provider ?? undefined;
      const cliChanged = nextProvider !== currentProvider;
      const modelChanged = nextModel !== normalizeRoutedModel(helper.model);
      const effortChanged = nextEffort !== (helper.effort || undefined);

      if (!cliChanged && !modelChanged && !effortChanged) {
        if (decisionId) settleAutoDecision(decisionId, 'cancelled');
        return { action: 'stay' };
      }

      const reroutedDecision: HelperDecisionRecord | undefined = decided.plan.decision
        ? { ...decided.plan.decision, reason: 'rerouted_on_wake' }
        : undefined;

      const next: AutoHelperWakeBeforeCommit = {
        provider: nextProvider,
        ...(nextModel && { model: nextModel }),
        ...(nextEffort && { effort: nextEffort }),
        cliChanged,
        routing: { ...decided.plan.routing, reason: 'rerouted_on_wake' },
      };

      if (request.beforeCommit) {
        let checked: AutoHelperWakeBeforeCommitResult;
        try {
          checked = await request.beforeCommit(next);
        } catch (err) {
          // telemetry-exempt: returned as fallback reason and logged by caller; wake continues on saved choice
          checked = { ok: false, reason: 'commit_failed', detail: errorText(err) };
        }
        if (checked.ok === false) {
          if (decisionId) settleAutoDecision(decisionId, 'creation_refused');
          return fallback(checked.reason, checked.detail);
        }
      }

      if (decisionId) commitAutoDecision(decisionId, helper.id, decisionNow);
      return { action: 'rerouted', ...next, ...(reroutedDecision && { decision: reroutedDecision }) };
    });
  } catch (err) {
    // telemetry-exempt: returned as fallback reason and logged by caller; wake continues on saved choice
    return fallback('routing_error', errorText(err));
  }
}
