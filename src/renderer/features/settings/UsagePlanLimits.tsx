/** Shared local and paired-computer plan-limit presentation. No reads or persisted state. */
import { useEffect, useState } from 'react';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { isProjectionCurrent, pacePercent } from '../../../shared/quota-pace';
import { remoteQuotaGroupName } from '../annex/remote-quota-labels';
import { SettingsField, SettingsSection } from './SettingsLayout';
import type { ShownBar, ShownQuota, ShownQuotas } from './usage-quota-cache';
import { asOfText, groupPlanBars, projectionText, remainingFill, remainingText, resetText } from './usage-format';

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

function PlanBar({ provider, bar, now }: { provider: string; bar: ShownBar; now: number }) {
  const remaining = remainingFill(bar, now);
  const label = remainingText(bar, now);
  const projections = (bar.projections ?? []).filter((p) => isProjectionCurrent(p, now));
  const elapsed = pacePercent(bar, now);
  const paceRemaining = elapsed === undefined ? undefined : 100 - elapsed;
  const paceNote = paceRemaining === undefined ? undefined : `Even pace would be ${Math.round(paceRemaining)}% remaining by now`;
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
          {...(remaining === null
            ? { 'aria-hidden': true }
            : { role: 'meter', 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': remaining, 'aria-valuetext': label })}
          className="h-full rounded-full overflow-hidden bg-surface-1"
        >
          {remaining !== null && <div className="h-full bg-ctp-accent" style={{ width: `${remaining}%` }} data-testid="usage-bar-fill" />}
        </div>
        {paceRemaining !== undefined && (
          <div aria-hidden="true" title={paceNote} className="absolute -top-0.5 -bottom-0.5 w-px bg-ctp-text" style={{ left: `${paceRemaining}%` }} data-testid="usage-bar-pace" />
        )}
      </div>
      {paceNote && <span className="sr-only">{paceNote}.</span>}
      {resets && <div>{resets}</div>}
      {remaining !== null && projections.map((p) => <div key={p.lookback}>{projectionText(bar, p)}</div>)}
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

function PlanBars({ provider, shown, now, remote }: { provider: string; shown: ShownQuota; now: number; remote: boolean }) {
  const { ungrouped, groups } = groupPlanBars(shown.bars, now);
  const renderBars = (bars: ShownBar[], group?: string) => (remote ? remotePlanBars(bars, group) : bars).map((bar) => (
    <PlanBar key={bar.key} provider={provider} bar={bar} now={now} />
  ));
  return (
    <>
      {renderBars(ungrouped)}
      {groups.map(({ group, bars }, index) => {
        const name = remote ? remoteQuotaGroupName(group, index) : group;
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

export function UsagePlanLimits({ quotas, refreshing, missed, remote = false }: {
  quotas: ShownQuotas;
  refreshing: boolean;
  missed: ReadonlySet<string>;
  remote?: boolean;
}) {
  const now = useNow();
  return (
    <SettingsSection title="Plan limits" meta={refreshing ? <span role="status">Refreshing…</span> : undefined}>
      {PLAN_PROVIDERS.map((p) => {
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
              ? <PlanBars provider={p.name} shown={shown} now={now} remote={remote} />
              : p.quotaKind === 'reader' && refreshing ? 'Reading…' : 'unknown'}
            testId={`usage-quota-${p.id}`}
          />
        );
      })}
    </SettingsSection>
  );
}
