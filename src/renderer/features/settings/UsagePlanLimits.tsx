/** Shared local and paired-computer plan-limit presentation. No reads or persisted state. */
import { useEffect, useState } from 'react';
import { autoReserve, isAutoReserveProvider, type AutoBudgetPolicy } from '../../../shared/helper-auto-budget';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { isProjectionCurrent, pacePercent } from '../../../shared/quota-pace';
import { remoteQuotaGroupName } from '../annex/remote-quota-labels';
import { SettingsField, SettingsSection } from './SettingsLayout';
import type { ShownBar, ShownQuota, ShownQuotas } from './usage-quota-cache';
import { asOfText, groupPlanBars, projectionText, usedFill, usedText, resetText } from './usage-format';

/** Providers whose limits can be read, then the ones whose limits can't (GitHub Copilot), last. */
export const PLAN_PROVIDERS = Object.values(PROVIDER_DESCRIPTORS)
  .map((d) => ({ id: d.id, name: d.displayName, quotaKind: d.helperRouting.quota }))
  .sort((a, b) => Number(a.quotaKind === 'unknown') - Number(b.quotaKind === 'unknown'));

const CLOCK_MS = 30_000;

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function PlanBar({ provider, bar, now, ceiling }: { provider: string; bar: ShownBar; now: number; ceiling?: number }) {
  const used = usedFill(bar, now);
  const label = usedText(bar, now);
  const projections = (bar.projections ?? []).filter((p) => isProjectionCurrent(p, now));
  const elapsed = pacePercent(bar, now);
  const paceUsed = elapsed === undefined ? undefined : elapsed;
  const paceNote = paceUsed === undefined ? undefined : `Even pace: ${Math.round(paceUsed)}% used by now`;
  const resets = resetText(bar, now);
  const name = [provider, bar.group, bar.limitName].filter(Boolean).join(' ');
  return (
    <div className="mt-1.5" data-testid="usage-bar">
      <div className="flex justify-between gap-3">
        <span className="text-ctp-text">{bar.label}</span>
        <span>{label}</span>
      </div>
      <div className="relative h-1.5 my-1">
        <div
          {...(used === null
            ? { 'aria-hidden': true }
            : { role: 'meter', 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': used, 'aria-valuetext': label })}
          className="h-full rounded-full overflow-hidden bg-surface-1"
        >
          {used !== null && <div className={`h-full ${used >= 100 ? 'bg-ctp-red' : used >= Math.min(80, ceiling ?? 100) ? 'bg-ctp-yellow' : 'bg-ctp-green'}`} style={{ width: `${used}%` }} data-testid="usage-bar-fill" />}
        </div>
        {ceiling !== undefined && used !== null && <div title={`Auto reserve ceiling (${ceiling}% used — ${100 - ceiling}% kept for manual CLI)`} className="absolute -top-0.5 -bottom-0.5 w-px bg-ctp-yellow" style={{ left: `${ceiling}%` }} data-testid="usage-bar-reserve" />}
        {paceUsed !== undefined && (
          <div aria-hidden="true" title={paceNote} className="absolute -top-0.5 -bottom-0.5 w-px bg-ctp-text" style={{ left: `${paceUsed}%` }} data-testid="usage-bar-pace" />
        )}
      </div>
      {ceiling !== undefined && used !== null && <span className="sr-only">Auto reserve ceiling ({ceiling}% used — {100 - ceiling}% kept for manual CLI).</span>}
      {paceNote && <span className="sr-only">{paceNote}.</span>}
      {resets && <div>{resets}</div>}
      {used !== null && projections.map((p) => <div key={p.lookback}>{projectionText(bar, p)}</div>)}
    </div>
  );
}

// Even ungrouped bars can carry host bucket, window or model names. Keep the
// original keys for grouping and projections, and render only public names.
function remotePlanBars(bars: ShownBar[], group?: string): ShownBar[] {
  let model = 0;
  return bars.map((bar) => {
    if (bar.key.startsWith('model:')) {
      const name = `Model ${++model}`;
      return { ...bar, group, label: `Weekly, ${name}`, limitName: `${name} weekly limit` };
    }
    switch (bar.limitName) {
      case 'weekly limit': return { ...bar, group, label: 'Weekly' };
      case '5-hour limit': return { ...bar, group, label: '5-hour' };
      case 'daily limit': return { ...bar, group, label: 'Daily' };
      default: return { ...bar, group, label: 'Other limit', limitName: 'other limit' };
    }
  });
}

function PlanBars({ provider, providerId, shown, now, remote, ceiling }: { ceiling?: number; provider: string; providerId: string; shown: ShownQuota; now: number; remote: boolean }) {
  const { ungrouped, groups } = groupPlanBars(shown.bars, now, providerId);
  const renderBars = (bars: ShownBar[], group?: string) => (remote ? remotePlanBars(bars, group) : bars).map((bar) => (
    <PlanBar key={bar.key} provider={provider} bar={bar} now={now} ceiling={ceiling} />
  ));
  return (
    <>
      {renderBars(ungrouped)}
      {groups.map(({ group, bars, tier }, index) => {
        const name = remote ? remoteQuotaGroupName(group, index) : group;
        const content = <><div className="mt-2 text-ctp-subtext0">{name}</div>{renderBars(bars, name)}</>;
        if (tier === 'secondary') return <details key={group} className="mt-2 text-ctp-subtext0"><summary>Other model pools</summary>{content}</details>;
        return (
          <div key={group}>
            <div className="mt-2 text-ctp-subtext0">{name}</div>
            {renderBars(bars, name)}
          </div>
        );
      })}
    </>
  );
}

export function UsagePlanLimits({ quotas, refreshing, missed, remote = false, reservePolicy, providerIds }: {
  quotas: ShownQuotas;
  refreshing: boolean;
  missed: ReadonlySet<string>;
  remote?: boolean;
  reservePolicy?: AutoBudgetPolicy | null;
  providerIds?: readonly string[];
}) {
  const now = useNow();
  return (
    <SettingsSection title="Plan limits" meta={refreshing ? <span role="status">Refreshing…</span> : undefined}>
      {PLAN_PROVIDERS.filter((p) => !providerIds || providerIds.includes(p.id)).map((p) => {
        const shown = p.quotaKind === 'reader' && quotas[p.id]?.bars.length ? quotas[p.id] : undefined;
        const age = shown && asOfText(shown.asOf, now);
        return (
          <SettingsField
            key={p.id}
            label={(
              <>
                {p.name}
                {age && <span className="ml-2 text-xs text-ctp-overlay1">{age}{!refreshing && missed.has(p.id) ? ', couldn’t refresh' : ''}</span>}
              </>
            )}
            help={shown
              ? <PlanBars ceiling={reservePolicy?.enabled && isAutoReserveProvider(p.id) ? 100 - autoReserve(reservePolicy.reserves, p.id) : undefined} providerId={p.id} provider={p.name} shown={shown} now={now} remote={remote} />
              : p.quotaKind === 'reader' && refreshing ? 'Reading…' : 'unknown'}
            testId={`usage-quota-${p.id}`}
          />
        );
      })}
    </SettingsSection>
  );
}
