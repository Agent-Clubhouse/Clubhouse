/** Shared local and paired-computer plan-limit presentation. No reads or persisted state. */
import { useEffect, useState, type ReactNode } from 'react';
import { textRole } from '../../components/typography';
import { autoReserve, isAutoReserveProvider, type AutoBudgetPolicy } from '../../../shared/helper-auto-budget';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { isProjectionCurrent, pacePercent } from '../../../shared/quota-pace';
import { remoteQuotaGroupName } from '../annex/remote-quota-labels';
import { SettingsField, SettingsSection } from './SettingsLayout';
import type { ShownBar, ShownQuota, ShownQuotas } from './usage-quota-cache';
import { asOfText, countdownText, groupPlanBars, projectionText, usedFill, usedText, resetText } from './usage-format';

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

/**
 * Which meter a forecast is about: "Weekly forecast", "5-hour forecast",
 * "Sonnet forecast". A grouped pool leads with its group.
 */
function forecastName(bar: ShownBar): string {
  const window = /^(.+) weekly limit$/.exec(bar.limitName)?.[1] ?? bar.label;
  return bar.group ? `${bar.group} · ${window} forecast` : `${window} forecast`;
}

function PlanBar({ provider, bar, now, ceiling, headlined }: {
  provider: string; bar: ShownBar; now: number; ceiling?: number;
  /** The card's headline already shows this window's percent and countdown. */
  headlined?: boolean;
}) {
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
        <span className={headlined ? 'sr-only' : 'text-ctp-subtext1 tabular-nums'}>{label}</span>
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
      {resets && <div className={headlined && countdownText(bar, now) ? 'sr-only' : 'text-ctp-subtext1'}>{resets}</div>}
      {used !== null && projections.length > 0 && (
        <details className="text-ctp-subtext1">
          <summary>{forecastName(bar)}</summary>
          {projections.map((p) => <div key={p.lookback}>{projectionText(bar, p)}</div>)}
        </details>
      )}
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

function PlanBars({ provider, providerId, shown, now, remote, ceiling, headlineKey }: { ceiling?: number; provider: string; providerId: string; shown: ShownQuota; now: number; remote: boolean; headlineKey?: string }) {
  const { ungrouped, groups } = groupPlanBars(shown.bars, now, providerId);
  const renderBars = (bars: ShownBar[], group?: string) => (remote ? remotePlanBars(bars, group) : bars).map((bar) => (
    <PlanBar key={bar.key} provider={provider} bar={bar} now={now} ceiling={ceiling} headlined={bar.key === headlineKey} />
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

/** The fullest window of the pools shown open, which is the one that limits work first. */
function limitingBar(providerId: string, shown: ShownQuota, now: number): { bar: ShownBar; used: number } | undefined {
  const { ungrouped, groups } = groupPlanBars(shown.bars, now, providerId);
  let top: { bar: ShownBar; used: number } | undefined;
  for (const bar of [...ungrouped, ...groups.filter((g) => g.tier !== 'secondary').flatMap((g) => g.bars)]) {
    const used = usedFill(bar, now);
    if (used !== null && (!top || used > top.used)) top = { bar, used };
  }
  return top;
}

/** One provider's Summary card. The open button sits outside the readings, so they stay plain content. */
function PlanCard({ id, name, label, help, top, ceiling, now, onOpen }: {
  id: string;
  name: string;
  label: ReactNode;
  help: ReactNode;
  top?: { bar: ShownBar; used: number };
  ceiling?: number;
  now: number;
  onOpen: (id: string) => void;
}) {
  const dot = !top ? 'bg-surface-2' : top.used >= 100 ? 'bg-ctp-red' : top.used >= Math.min(80, ceiling ?? 100) ? 'bg-ctp-yellow' : 'bg-ctp-green';
  const countdown = top && countdownText(top.bar, now);
  return (
    // The whole card opens the tab for a pointer; the button is the keyboard and screen reader route.
    <div
      className="flex flex-col border border-surface-1 rounded-lg bg-ctp-mantle p-3 cursor-pointer hover:border-surface-2"
      onClick={(event) => { if (!(event.target as Element).closest('button, summary')) onOpen(id); }}
      data-testid={`usage-card-${id}`}
    >
      <div className={`flex-1 ${textRole.help}`} data-testid={`usage-quota-${id}`}>
        <div className={`flex items-center gap-2 ${textRole.label}`}>
          <span aria-hidden="true" className={`w-2 h-2 rounded-full flex-shrink-0 ${dot}`} />
          <span>{label}</span>
        </div>
        {top && (
          <div className="flex items-baseline gap-2 mt-2">
            <span className={`${textRole.metric} tabular-nums`}>{top.used}%</span>
            <span>{top.bar.limitName}{countdown ? ` · ${countdown}` : ''}</span>
          </div>
        )}
        <div className="mt-1">{help}</div>
      </div>
      <button type="button" aria-label={`Open ${name} tab`} onClick={() => onOpen(id)} className={`self-start mt-2 rounded border border-surface-1 px-2 py-0.5 ${textRole.caption} cursor-pointer hover:text-ctp-text focus-ring`}>Details</button>
    </div>
  );
}

export function UsagePlanLimits({ quotas, refreshing, missed, remote = false, reservePolicy, providerIds, onOpenProvider }: {
  quotas: ShownQuotas;
  refreshing: boolean;
  missed: ReadonlySet<string>;
  remote?: boolean;
  reservePolicy?: AutoBudgetPolicy | null;
  providerIds?: readonly string[];
  /** Draws the providers as overview cards that open a provider's tab. */
  onOpenProvider?: (id: string) => void;
}) {
  const now = useNow();
  return (
    <SettingsSection title="Plan limits" meta={refreshing ? <span role="status">Refreshing…</span> : undefined}>
      <div className={onOpenProvider ? 'grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2 py-1' : undefined}>
        {PLAN_PROVIDERS.filter((p) => !providerIds || providerIds.includes(p.id)).map((p) => {
          const shown = p.quotaKind === 'reader' && quotas[p.id]?.bars.length ? quotas[p.id] : undefined;
          const age = shown && asOfText(shown.asOf, now);
          const ceiling = reservePolicy?.enabled && isAutoReserveProvider(p.id) ? 100 - autoReserve(reservePolicy.reserves, p.id) : undefined;
          const label = (
            <>
              {p.name}
              {age && <span className={`ml-2 ${textRole.help}`}>{age}{!refreshing && missed.has(p.id) ? ', couldn’t refresh' : ''}</span>}
            </>
          );
          const top = onOpenProvider && shown ? limitingBar(p.id, shown, now) : undefined;
          const help = shown
            ? <PlanBars headlineKey={top?.bar.key} ceiling={ceiling} providerId={p.id} provider={p.name} shown={shown} now={now} remote={remote} />
            : p.quotaKind === 'reader' && refreshing ? 'Reading…' : 'unknown';
          return onOpenProvider
            ? <PlanCard key={p.id} id={p.id} name={p.name} label={label} help={help} top={top} ceiling={ceiling} now={now} onOpen={onOpenProvider} />
            : <SettingsField key={p.id} label={label} help={help} testId={`usage-quota-${p.id}`} />;
        })}
      </div>
    </SettingsSection>
  );
}
