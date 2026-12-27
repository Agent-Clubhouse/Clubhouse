import { QUOTA_COOLDOWN_MINUTES, quotaRearmPercent, type QuotaTrigger } from '../../../shared/actions';
import type { QuotaWindow } from '../../../shared/helper-routing';
import { quotaWindowKey, sameReset } from '../../../shared/quota-pace';

export interface QuotaTriggerState {
  armed: boolean;
  lastFiredAt?: number;
  firedResetsAt?: number;
}

export function evaluateQuotaTrigger(
  trigger: QuotaTrigger,
  windows: readonly QuotaWindow[],
  previous: QuotaTriggerState | undefined,
  now: number,
  staleMs: number,
): { fire: boolean; detail: string; state?: QuotaTriggerState } {
  // A reading whose reset has passed says nothing about the window that followed it.
  const window = windows.filter((value) => quotaWindowKey(value) === trigger.windowKey && (value.resetsAt === undefined || value.resetsAt > now))
    .reduce<QuotaWindow | undefined>((latest, value) => !latest || value.asOf > latest.asOf ? value : latest, undefined);
  const label = `${trigger.provider} ${trigger.windowKey}`;
  if (!window || now - window.asOf > staleMs) {
    return { fire: false, detail: `No fresh cached quota for ${label}.` };
  }
  const { usedPercent, limitReached, resetsAt } = window;
  const rolledOver = previous?.firedResetsAt !== undefined && resetsAt !== undefined && !sameReset(previous.firedResetsAt, resetsAt);
  const rearmed = (usedPercent !== undefined && usedPercent <= quotaRearmPercent(trigger) && !limitReached) || rolledOver;
  const armed = (previous?.armed ?? true) || rearmed;
  const crossed = (trigger.thresholdPercent !== undefined && usedPercent !== undefined && usedPercent >= trigger.thresholdPercent)
    || (trigger.onLimitReached === true && limitReached === true && !window.unscopedLimitReached);
  const cooling = previous?.lastFiredAt !== undefined && now - previous.lastFiredAt < (trigger.cooldownMinutes ?? QUOTA_COOLDOWN_MINUTES) * 60_000;
  const reading = `${label}: ${usedPercent === undefined ? 'usage percentage unavailable' : `${usedPercent}% used`}${limitReached ? ', limit reached' : ''}`;
  if (armed && crossed && !cooling) {
    return { fire: true, detail: reading, state: { armed: false, lastFiredAt: now, ...(resetsAt !== undefined && { firedResetsAt: resetsAt }) } };
  }
  const why = !crossed ? 'the trigger condition is below threshold or unavailable' : !armed ? 'waiting to re-arm' : 'in cooldown';
  return { fire: false, detail: `${reading} (${why}).`, ...(previous && armed !== previous.armed && { state: { ...previous, armed } }) };
}
