/** One exact-plan registration/dispatch path. Production adapters cannot opt in without native evidence. */
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { dispatchProtectedHook, type HostHookDecision } from '../../orchestrators/managed-hook-contract';
import { PluginHookGovernance, type PluginHookInput } from './plugin-hook-governance';
import { PluginHookRunner } from './plugin-hook-runner';
import { PluginHookStaging, type HookStageReceipt } from './plugin-hook-staging';

export class PluginHookExecution {
  private readonly registrations = new Map<string, { stage: HookStageReceipt; inflight: number; uncertain: boolean; retired: boolean }>();
  constructor(private readonly governance: PluginHookGovernance, private readonly staging: PluginHookStaging,
    private readonly runner: PluginHookRunner) {}
  private key(input: PluginHookInput): string {
    return canonicalHash([input.binding.host, input.binding.project, input.binding.incarnation, input.pluginId, input.constituentKey]);
  }
  register(input: PluginHookInput): void {
    this.governance.assertAdmitted(input); input.current();
    const old = this.registrations.get(this.key(input));
    if (old && !old.retired && old.stage.executionPlanDigest.sha256 === input.digest.sha256) { this.staging.verify(old.stage); return; }
    if (old) { old.retired = true; if (!old.inflight && !old.uncertain) this.staging.retire(old.stage); }
    const stage = this.staging.stage(input.digest, input.inventory, () => this.governance.assertAdmitted(input));
    this.governance.assertAdmitted(input);
    this.registrations.set(this.key(input), { stage, inflight: 0, uncertain: false, retired: false });
    this.governance.registered(input);
  }
  async dispatch(input: PluginHookInput, event: { event: string; toolName?: string }, env: Readonly<Record<string, string>>,
    mandatory: () => Promise<HostHookDecision>, accounted: () => Promise<void>): Promise<HostHookDecision> {
    // Mandatory policy always runs, even when the registration/admission is absent or retired.
    return dispatchProtectedHook(mandatory, async () => {
      const registration = this.registrations.get(this.key(input));
      if (!registration || registration.retired || registration.stage.executionPlanDigest.sha256 !== input.digest.sha256) return 'failed';
      registration.inflight++;
      try {
        return await this.governance.dispatch(input, (signal, current, outcome) => this.runner.dispatch({
          digest: input.digest, stage: registration.stage, hook: input.hook, runnerBinding: input.binding.runner,
          event, env, signal, current, outcome: value => { registration.uncertain = value === 'cancellation_pending'; outcome(value); }, matcher: this.governance.matcher(input) }));
      } finally {
        registration.inflight--;
        if (registration.retired && !registration.inflight && !registration.uncertain) this.staging.retire(registration.stage);
      }
    }, accounted);
  }
  retire(input: PluginHookInput) {
    this.governance.retireInput(input);
    const registration = this.registrations.get(this.key(input));
    if (!registration) return { cleanup: 'not_staged' as const };
    registration.retired = true;
    return registration.inflight || registration.uncertain ? { cleanup: 'waiting_for_inflight' as const } : this.staging.retire(registration.stage);
  }
}
