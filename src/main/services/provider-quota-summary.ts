import { poolLabel, quotaPools, type QuotaPoolView, type QuotaView } from '../../shared/helper-routing';

/**
 * For reporting only. A reached bucket limits its own group. With no model
 * selected, report the healthiest measured group, keeping all the evidence
 * but no single group's reset or limiting window as a provider-wide fact.
 * Auto, cooldowns and model-specific alerts still consume the original read.
 */
export function mixedPoolSummary(provider: string, raw: QuotaView, now: number, pools?: QuotaPoolView[]) {
  if (raw.state !== 'exhausted' || raw.unscopedLimitReached !== false) return;
  const groups = pools ?? quotaPools(provider, raw, now);
  const exhausted = groups.filter((p) => p.quota.state === 'exhausted');
  if (!exhausted.length) return;
  const state = (['known', 'low', 'near_limit'] as const).find((s) => groups.some((p) => p.quota.state === s));
  if (!state) return;

  const { limitingWindow: _window, resetsAt: _reset, ...reading } = raw;
  return { quota: { ...reading, state }, exhausted };
}

/** Only used with bucket-scoped limits, never runtime cooldown estimates. */
export function exhaustedPoolText(pools: QuotaPoolView[]): string {
  return pools.map(({ id, quota }) => {
    const name = poolLabel(id) || 'one model group';
    const reset = quota.resetsAt && new Date(quota.resetsAt).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    return `Limit reached for ${name}.${reset ? ` Resets ${reset}.` : ''}`;
  }).join(' ');
}
