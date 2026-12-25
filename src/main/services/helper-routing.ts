/**
 * Helper presets and what a start decides from them (#2671,
 * docs/helper-auto-routing.md). Stage 2: `difficulty` picks a model and effort on
 * one CLI. Explicit arguments win over a preset.
 *
 * Presets are checked against the CLI's own list when written and again when
 * used. A saved value is never rewritten: one no longer offered shows as stale,
 * the built-in is used if it's valid and says so, and otherwise the start is
 * refused. Only Antigravity deliberately maps to its CLI default.
 */
import { untriedTrials } from './helper-auto-decision';
import { _resetHelperAutoStateForTesting } from './helper-auto-state';
import { _resetQuotaPacingForTesting } from './helper-quota-pacing';
import { resetHelperRoutingRevisionForTesting } from './helper-routing-settings';
import { resetHelperRoutingWritesForTesting } from './helper-routing-writes';

export { antigravityAutoQuota } from '../../shared/helper-routing';
export { resolveAutoLevel } from './helper-routing-cells';
export type { AutoLevelResolution } from './helper-routing-cells';
export { helperRoutingRevision, onHelperRoutingChanged, readHelperAuto, readHelperRouting } from './helper-routing-settings';
export { HelperRoutingError, _settleHelperRoutingForTesting, updateHelperPresets } from './helper-routing-writes';
export type { HelperRoutingErrorCode } from './helper-routing-writes';
export { AUTO_CLI, autoOffRefusal } from './helper-start-request';
export type { ControllerHelperStartPlanRequest, StartPlan, StartPlanRequest, StartPlanResult } from './helper-start-request';
export { planControllerHelperStart, planHelperStart } from './helper-start-plan';
export { decideAutoPlan } from './helper-auto-decision';
export { evaluateAutoHelperWake } from './helper-auto-wake';
export type { AutoHelperWakeBeforeCommit, AutoHelperWakeBeforeCommitResult, AutoHelperWakeRequest, AutoHelperWakeResult } from './helper-auto-wake';
export { startDecisionRecord } from './helper-decision-record';
export type { AutoLoad } from './helper-decision-record';

/** For testing. */
export function _resetHelperRoutingForTesting(): void {
  resetHelperRoutingRevisionForTesting();
  _resetHelperAutoStateForTesting();
  _resetQuotaPacingForTesting();
  untriedTrials.clear();
  resetHelperRoutingWritesForTesting();
}
