import type { HelperAutoRuleStep } from '../../../shared/actions';
import { helperAutoRuleStatus, type HelperAutoRule } from '../../../shared/helper-auto-rules';
import { appLog } from '../log-service';
import { emitChanged } from '../helper-routing-settings';
import { peekHelperAutoRules, transformHelperAutoRules } from '../orchestration-settings';
import { appendSettingsAudit } from '../settings-audit';
import type { StepContext } from './engine-ports';

export function helperRuleChanges(step: HelperAutoRuleStep, rules: readonly HelperAutoRule[], now: number) {
  const changed: string[] = [];
  const after = rules.flatMap((rule) => {
    const matches = step.operation === 'expire_provider' ? rule.provider === step.provider
      : step.operation === 'expire_rule' ? rule.id === step.ruleId
        : (!step.ruleId || rule.id === step.ruleId) && (!step.provider || rule.provider === step.provider);
    if (!matches || helperAutoRuleStatus(rule, now) === 'Expired') return [rule];
    if (step.operation === 'shift_priority') {
      if (rule.priority === (step.priority || undefined)) return [rule];
      changed.push(rule.id);
      const { priority: _old, ...rest } = rule;
      return [{ ...rest, ...(step.priority && { priority: step.priority }) }];
    }
    changed.push(rule.id);
    return rule.startMs >= now ? [] : [{ ...rule, endMs: now }];
  });
  return { after, changed };
}

export function actionAuditActor(ctx: StepContext) {
  const owner = ctx.action.owner;
  return owner.kind === 'dispatcher' ? { surface: 'dispatcher' as const, actorId: ctx.dispatcherAgentId }
    : owner.kind === 'agent' ? { surface: 'mcp' as const, actorId: owner.agentId }
      : { surface: 'system' as const };
}

export async function helperAutoStep(step: HelperAutoRuleStep, ctx: StepContext, dryRun: boolean) {
  const now = Date.now();
  let before: HelperAutoRule[] = dryRun ? peekHelperAutoRules() : [];
  let plan = helperRuleChanges(step, before, now);
  if (!dryRun) {
    await transformHelperAutoRules((current) => {
      if (ctx.stillAllowed && !ctx.stillAllowed()) throw new Error('Helper Auto settings permission changed before the write.');
      before = current;
      plan = helperRuleChanges(step, current, Date.now());
      return plan.after;
    });
    if (plan.changed.length) emitChanged();
    await appendSettingsAudit({ ...actionAuditActor(ctx), scope: 'app', key: 'helper_auto.rules', before: JSON.stringify(before), after: JSON.stringify(plan.after), outcome: 'ok' });
    appLog('core:actions', 'info', 'Helper Auto rule action evaluated', { meta: { actionId: ctx.action.id, operation: step.operation, count: plan.changed.length } });
  }
  const verb = step.operation === 'shift_priority' ? (dryRun ? 'Would change priority for' : 'Changed priority for') : (dryRun ? 'Would expire' : 'Expired');
  const detail = plan.changed.length ? `${verb} ${plan.changed.length} helper Auto rule(s): ${plan.changed.join(', ')}.` : 'No matching active or scheduled helper Auto rules need changing.';
  return { kind: step.kind, outcome: 'done' as const, detail, ...(dryRun && { preview: { affectedRuleIds: plan.changed } }) };
}
