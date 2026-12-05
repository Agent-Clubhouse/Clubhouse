/**
 * App settings, Usage (docs/usage-attribution.md): each provider's plan
 * limits, and the tokens Clubhouse's agents used, from the local usage log.
 * Opening the page shows the limits it last showed and asks each CLI again;
 * nothing is sent anywhere.
 */
import { useCallback, useEffect, useState } from 'react';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { pacePercent, type QuotaBar, type QuotaProjection } from '../../../shared/quota-pace';
import type { UsageSummary, UsageSummaryDays } from '../../../shared/usage-summary';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { isQuotaAnswer, loadShownQuotas, nextShownQuota, saveShownQuotas, type ShownQuota } from './usage-quota-cache';
import { asOfText, projectionText, resetText, roleName, usageText, usedFill, usedText } from './usage-format';

/** Providers whose limits can be read, then the ones whose limits can't (GitHub Copilot), last. */
const PLAN_PROVIDERS = Object.values(PROVIDER_DESCRIPTORS)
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

function PlanBar({ provider, bar, projections, now }: { provider: string; bar: QuotaBar; projections: QuotaProjection[]; now: number }) {
  const used = usedFill(bar, now);
  const pace = pacePercent(bar, now);
  const paceNote = pace === undefined ? undefined : `Even pace would be ${Math.round(pace)}% used by now`;
  const resets = resetText(bar, now);
  const name = [provider, bar.group, bar.limitName].filter(Boolean).join(' ');
  return (
    <div className="mt-1.5" data-testid="usage-bar">
      <div className="flex justify-between gap-3">
        <span className="text-ctp-text">{bar.label}</span>
        <span>{usedText(bar, now)}</span>
      </div>
      <div className="relative h-1.5 my-1">
        <div
          {...(used === null
            ? { 'aria-hidden': true }
            : { role: 'meter', 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': used, 'aria-valuetext': usedText(bar, now) })}
          className="h-full rounded-full overflow-hidden bg-surface-1"
        >
          {used !== null && <div className="h-full bg-ctp-accent" style={{ width: `${used}%` }} data-testid="usage-bar-fill" />}
        </div>
        {pace !== undefined && (
          <div aria-hidden="true" title={paceNote} className="absolute -top-0.5 -bottom-0.5 w-px bg-ctp-text" style={{ left: `${pace}%` }} data-testid="usage-bar-pace" />
        )}
      </div>
      {paceNote && <span className="sr-only">{paceNote}.</span>}
      {resets && <div>{resets}</div>}
      {used !== null && projections.map((p) => <div key={p.lookback}>{projectionText(bar, p)}</div>)}
    </div>
  );
}

function PlanBars({ provider, shown, projections, now }: { provider: string; shown: ShownQuota; projections: Record<string, QuotaProjection[]>; now: number }) {
  return (
    <>
      {shown.bars.map((bar, i) => (
        <div key={bar.key}>
          {bar.group && bar.group !== shown.bars[i - 1]?.group && <div className="mt-2 text-ctp-subtext0">{bar.group}</div>}
          <PlanBar provider={provider} bar={bar} projections={projections[bar.key] ?? []} now={now} />
        </div>
      ))}
    </>
  );
}

function usePlanLimits() {
  const [quotas, setQuotas] = useState(loadShownQuotas);
  const [projections, setProjections] = useState<Record<string, Record<string, QuotaProjection[]>>>({});
  const [refreshing, setRefreshing] = useState(true);
  const [missed, setMissed] = useState<ReadonlySet<string>>(new Set());

  const take = useCallback((summary: UsageSummary) => {
    const now = Date.now();
    const answered = summary.providers.filter((p) => isQuotaAnswer(p.quota));
    setQuotas((before) => {
      const next = { ...before };
      for (const p of answered) {
        const shown = nextShownQuota(before[p.id], p.quota, now);
        if (shown) next[p.id] = shown;
        else delete next[p.id];
      }
      return next;
    });
    setProjections((before) => ({ ...before, ...Object.fromEntries(answered.map((p) => [p.id, p.projections ?? {}])) }));
    setMissed((before) => new Set([...before].filter((id) => !answered.some((p) => p.id === id))));
  }, []);

  useEffect(() => { saveShownQuotas(quotas); }, [quotas]);

  useEffect(() => {
    let alive = true;
    window.clubhouse.app.getUsageSummary(1, { refreshQuota: true }).then(
      (summary) => {
        if (!alive) return;
        take(summary);
        const unread = summary.providers.filter((p) => p.quotaKind === 'reader' && !isQuotaAnswer(p.quota)).map((p) => p.id);
        setMissed(new Set(unread));
        setProjections((before) => Object.fromEntries(Object.entries(before).filter(([id]) => !unread.includes(id))));
        setRefreshing(false);
      },
      // telemetry-exempt: the page says the limits couldn’t be refreshed.
      () => {
        if (!alive) return;
        setMissed(new Set(PLAN_PROVIDERS.map((p) => p.id)));
        setRefreshing(false);
      },
    );
    return () => { alive = false; };
  }, [take]);

  return { quotas, projections, refreshing, missed, take };
}

export function UsageSettingsView() {
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { quotas, projections, refreshing, missed, take } = usePlanLimits();
  const now = useNow();

  useEffect(() => {
    let alive = true;
    setError(null);
    window.clubhouse.app.getUsageSummary(days).then(
      (loaded) => {
        if (!alive) return;
        setSummary(loaded);
        take(loaded);
      },
      // telemetry-exempt: shown on the page.
      (err: unknown) => { if (alive) setError(`Couldn’t read usage. ${err instanceof Error ? err.message : String(err)}`); },
    );
    return () => { alive = false; };
  }, [days, take]);

  const period = (
    <select
      aria-label="Period"
      value={days}
      onChange={(e) => setDays(Number(e.target.value) as UsageSummaryDays)}
      className="text-xs bg-ctp-mantle border border-surface-1 rounded px-1.5 py-0.5 text-ctp-text"
      data-testid="usage-period"
    >
      <option value={1}>Today</option>
      <option value={7}>Last 7 days</option>
    </select>
  );

  return (
    <SettingsPage
      title="Usage"
      description="Plan limits as each CLI reports them, and the tokens your agents used. Read from this computer only."
      testId="usage-settings"
    >
      {error && <p className={settingsError}>{error}</p>}

      <SettingsSection title="Plan limits" meta={refreshing ? <span role="status">Refreshing…</span> : undefined}>
        {PLAN_PROVIDERS.map((p) => {
          const shown = p.quotaKind === 'reader' ? quotas[p.id] : undefined;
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
                ? <PlanBars provider={p.name} shown={shown} projections={projections[p.id] ?? {}} now={now} />
                : p.quotaKind === 'reader' && refreshing ? 'Reading…' : 'unknown'}
              testId={`usage-quota-${p.id}`}
            />
          );
        })}
      </SettingsSection>

      <SettingsSection title="Tokens used" meta={summary ? `Since ${summary.since} (UTC)` : undefined} actions={period}>
        {summary?.noLines && (
          <p className={`${settingsHelp} py-2`} data-testid="usage-no-lines">
            {summary.linesRecorded
              ? 'No usage recorded for this period yet.'
              : 'No usage recorded for this period. Usage is recorded while Logging is on, with core:usage on at Info or more detail.'}
          </p>
        )}
        {summary && !summary.noLines && summary.providers.map((p) => (
          <SettingsField key={p.id} label={p.name} help={usageText(p.usage)} testId={`usage-tokens-${p.id}`} />
        ))}
        {summary && !summary.noLines && summary.otherProviders.map((p) => (
          <SettingsField key={p.provider} label={p.provider} help={usageText(p)} />
        ))}
      </SettingsSection>

      {summary && !summary.noLines && (
        <SettingsSection title="By role">
          {summary.roles.map((r) => (
            <SettingsField key={r.role} label={roleName(r.role)} help={usageText(r)} testId={`usage-role-${r.role}`} />
          ))}
        </SettingsSection>
      )}

      <p className={`${settingsHelp} mt-4`}>
        Covers chat, headless and terminal runs. Terminal runs are read from Claude Code and Codex session files; Copilot and Antigravity terminal runs aren’t covered. Input includes cached input.
      </p>
    </SettingsPage>
  );
}
