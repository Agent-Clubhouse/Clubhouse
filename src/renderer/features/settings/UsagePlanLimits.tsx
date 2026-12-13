/** Shared local and paired-computer plan-limit presentation. No reads or persisted state. */
import { useEffect, useState } from 'react';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { isProjectionCurrent, pacePercent } from '../../../shared/quota-pace';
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

function PlanBars({ provider, shown, now }: { provider: string; shown: ShownQuota; now: number }) {
  const [expanded, setExpanded] = useState<boolean>();
  const { ungrouped, limiting, others } = groupPlanBars(shown.bars, now);
  // When the tightest group is out, show the other groups alongside it.
  const open = expanded ?? limiting?.bars.some((bar) => bar.limitReached && remainingFill(bar, now) === 0) ?? false;
  const toggleLabel = others.length === 1 ? '1 other model group' : `${others.length} other model groups`;
  return (
    <>
      {ungrouped.map((bar) => (
        <PlanBar key={bar.key} provider={provider} bar={bar} now={now} />
      ))}
      {limiting && (
        <div>
          <div className="mt-2 text-ctp-subtext0">{limiting.group}</div>
          {limiting.bars.map((bar) => (
            <PlanBar key={bar.key} provider={provider} bar={bar} now={now} />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            className="text-xs text-ctp-accent hover:underline"
            aria-expanded={open}
            onClick={() => setExpanded(!open)}
          >
            {open ? `Hide ${toggleLabel}` : `Show ${toggleLabel}`}
          </button>
          {open && others.map((group) => (
            <div key={group.group}>
              <div className="mt-2 text-ctp-subtext0">{group.group}</div>
              {group.bars.map((bar) => (
                <PlanBar key={bar.key} provider={provider} bar={bar} now={now} />
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function UsagePlanLimits({ quotas, refreshing, missed }: {
  quotas: ShownQuotas;
  refreshing: boolean;
  missed: ReadonlySet<string>;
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
              ? <PlanBars provider={p.name} shown={shown} now={now} />
              : p.quotaKind === 'reader' && refreshing ? 'Reading…' : 'unknown'}
            testId={`usage-quota-${p.id}`}
          />
        );
      })}
    </SettingsSection>
  );
}
