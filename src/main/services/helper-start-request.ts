/** What a helper's start is asked for, and the plan or refusal it gets back. */
import {
  type AutoCandidateProvider, type AutoLevel, type HelperAutoView, type HelperDifficulty, type HelperRouting, type HelperRoutingSkip, type PresetCell,
  type QuotaCooldownClearReason, type QuotaView, routingLabel,
} from '../../shared/helper-routing';
import type { HelperDecisionRecord, HelperTaskProfile } from '../../shared/telemetry/helper-usage-contract';
import type { AutoCell } from './helper-routing-cells';

export const AUTO_CLI = 'auto';

export interface StartPlanRequest {
  /** Whether this orchestrator may use Auto, for `cli: "auto"`. */
  auto?: HelperAutoView;
  cli?: string;
  model?: string;
  effort?: string;
  difficulty?: string;
  taskProfile?: HelperTaskProfile;
  /** Unattended Actions must use a provider that supports headless starts. */
  requireHeadless?: boolean;
  /** The CLI the helper gets when nothing else names one. */
  orchestratorCli?: string;
  /** The project the helper is created in: Auto checks its CLIs there. */
  projectPath: string;
}

/** One provider Auto could still use, with what it would run. */
export interface AutoOption {
  provider: AutoCandidateProvider;
  cell: AutoCell;
  configuredCell: PresetCell;
  quota: QuotaView;
  /** Provider: see candidateKey. A pool other than the preset's own has its own key (poolKey). */
  key: string;
  /** The plan-limit pool this option spends, for a provider that reports more than one (#5689). */
  pool?: string;
  /** That pool hasn't been used yet, so its room is unknown. */
  untried?: true;
}

/** A pool Auto couldn't offer, and why, for the decision record. */
export interface PoolSkip {
  provider: string;
  pool: string;
  code: HelperRoutingSkip;
}

export interface StartPlan {
  /** Auto, waiting to be decided under the start lock: see decideAutoPlan. */
  pendingAuto?: { options: AutoOption[]; skipped: Record<string, HelperRoutingSkip>; poolSkips?: PoolSkip[]; cooldownCleared?: Record<string, QuotaCooldownClearReason>; difficulty: HelperDifficulty; taskProfile?: HelperTaskProfile; orchestratorCli?: string };
  /** An Auto decision's record, once made. Its id is the reservation's; the caller adds the helper id. */
  decision?: HelperDecisionRecord;
  provider?: string;
  model?: string;
  effort?: string;
  routing: HelperRouting;
  /** A preset that couldn't be fully checked. */
  warning?: string;
}

export type StartPlanResult =
  | { ok: true; plan: StartPlan | null }
  /** `message` is for the orchestrator. `userReason` follows "because" in what a person who approved the start reads. */
  | { ok: false; code: 'no_valid_mapping' | 'auto_not_supported' | 'auto_off' | 'no_candidate'; message: string; userReason: string; decision?: HelperDecisionRecord };

export type StartRefusal = Extract<StartPlanResult, { ok: false }>;

export const refusal = (code: StartRefusal['code'], message: string, userReason: string): StartRefusal => ({ ok: false, code, message, userReason });

/**
 * Controller-helper routing (#4749): replaces `dispatcher_locked` with an
 * explicit controller Auto policy supporting `provider: "auto"` + `difficulty`
 * (`easy`, `medium`, `hard`) and internal Clubhouse levels (`minimum`, `maximum`
 * via `resolveAutoLevel`).
 */
export interface ControllerHelperStartPlanRequest extends Omit<StartPlanRequest, 'auto' | 'projectPath'> {
  /** Internal Clubhouse Auto level (`minimum`, `easy`, `medium`, `hard`, `maximum`) for controller helpers (call summaries at `minimum`). */
  autoLevel?: AutoLevel;
  /** Optional registered target project path; omitted for non-project controller helpers. */
  projectPath?: string;
}

/** The refusal for `cli: "auto"` while it's off, saying why. */
export function autoOffRefusal(auto: HelperAutoView | undefined): StartRefusal {
  const why = routingLabel('autoOff', auto?.reason ?? 'not_enabled');
  return refusal('auto_off', `Smart routing is off for you: ${why}. Name a CLI, or ask the user to turn it on.`, `Smart routing is off: ${why}.`);
}
