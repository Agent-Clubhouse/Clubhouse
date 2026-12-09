/**
 * App settings, Usage (docs/usage-attribution.md): each provider's plan
 * limits, and the tokens Clubhouse's agents used, from the local usage log.
 * Opening the page shows the limits it last showed and asks each CLI again;
 * nothing is sent anywhere.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { isProjectionCurrent, pacePercent } from '../../../shared/quota-pace';
import type { UsageSummary, UsageSummaryDays } from '../../../shared/usage-summary';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { isQuotaAnswer, loadShownQuotas, nextShownQuota, saveShownQuotas, type ShownBar, type ShownQuota } from './usage-quota-cache';
import { asOfText, groupPlanBars, projectionText, remainingFill, remainingText, resetText, roleName, usageText } from './usage-format';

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
  const [expanded, setExpanded] = useState(false);
  const { ungrouped, limiting, others } = groupPlanBars(shown.bars, now);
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
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? `Hide ${toggleLabel}` : `Show ${toggleLabel}`}
          </button>
          {expanded && others.map((group) => (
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

function usePlanLimits() {
  const [refreshId, setRefreshId] = useState(0);
  const [quotas, setQuotas] = useState(loadShownQuotas);
  const [refreshing, setRefreshing] = useState(true);
  const [missed, setMissed] = useState<ReadonlySet<string>>(new Set());
  const missedAt = useRef(new Map<string, number>());

  const take = useCallback((summary: UsageSummary) => {
    const now = Date.now();
    const answered = summary.providers.filter((p) => isQuotaAnswer(p.quota));
    setQuotas((before) => {
      const next = { ...before };
      for (const p of answered) {
        const shown = nextShownQuota(before[p.id], p.quota, now, p);
        if (shown) next[p.id] = shown;
      }
      return next;
    });
    // A late cached summary cannot turn a missed refresh into a success.
    // Only evidence read after that failure can clear its warning here.
    setMissed((before) => new Set([...before].filter((id) => !answered.some((p) => p.id === id
      && Date.parse(p.quota?.asOf ?? '') > (missedAt.current.get(id) ?? -Infinity)))));
  }, []);

  useEffect(() => { saveShownQuotas(quotas); }, [quotas]);

  useEffect(() => {
    let alive = true;
    window.clubhouse.app.getUsageSummary(1, { refreshQuota: true }).then(
      (summary) => {
        if (!alive) return;
        take(summary);
        const unread = summary.providers.filter((p) => p.quotaKind === 'reader' && !isQuotaAnswer(p.quota)).map((p) => p.id);
        missedAt.current = new Map(unread.map((id) => [id, Date.now()]));
        setMissed(new Set(unread));
        setRefreshing(false);
      },
      // The page says the limits couldn’t be refreshed.
      () => {
        if (!alive) return;
        missedAt.current = new Map(PLAN_PROVIDERS.map((p) => [p.id, Date.now()]));
        setMissed(new Set(PLAN_PROVIDERS.map((p) => p.id)));
        setRefreshing(false);
      },
    );
    return () => { alive = false; };
  }, [take, refreshId]);

  const refresh = () => { setRefreshing(true); setRefreshId((id) => id + 1); };
  return { quotas, refreshing, missed, take, refresh };
}

export function UsageSettingsView() {
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { quotas, refreshing, missed, take, refresh } = usePlanLimits();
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
      // Shown on the page.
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
      actions={<Button kind="ghost" onClick={refresh} disabled={refreshing}>Refresh</Button>}
      description="Plan limits as each CLI reports them, and the tokens your agents used. Read from this computer only."
      testId="usage-settings"
    >
      {error && <p className={settingsError}>{error}</p>}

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
