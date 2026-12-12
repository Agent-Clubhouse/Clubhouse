/**
 * App settings, Usage (docs/usage-attribution.md): each provider's plan
 * limits, and the tokens Clubhouse's agents used, from the local usage log.
 * Opening the page shows the limits it last showed and asks each CLI again;
 * nothing is sent anywhere.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import type { UsageSummary, UsageSummaryDays } from '../../../shared/usage-summary';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { isQuotaAnswer, loadShownQuotas, nextShownQuota, saveShownQuotas } from './usage-quota-cache';
import { providerUsageText, roleName, usageText } from './usage-format';
import { PLAN_PROVIDERS, UsagePlanLimits } from './UsagePlanLimits';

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
  return { quotas, refreshing, missed, take, refresh, refreshId };
}

export function UsageSettingsView() {
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const [loadedSummary, setSummary] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { quotas, refreshing, missed, take, refresh, refreshId } = usePlanLimits();
  // Gate in the render itself: effects run after the period selector changes.
  const summary = loadedSummary?.days === days ? loadedSummary : null;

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
  }, [days, take, refreshId]);

  const period = (
    <select
      aria-label="Period"
      value={days}
      onChange={(e) => setDays(Number(e.target.value) as UsageSummaryDays)}
      className="text-xs bg-ctp-mantle border border-surface-1 rounded px-1.5 py-0.5 text-ctp-text"
      data-testid="usage-period"
    >
      <option value={1}>Today (UTC)</option>
      <option value={7}>Last 7 days (UTC)</option>
    </select>
  );

  return (
    <SettingsPage
      title="Usage"
      actions={<Button kind="ghost" onClick={refresh} disabled={refreshing}>Refresh</Button>}
      description="Plan limits as each CLI reports them, and the tokens your agents used. Read from this computer only."
      testId="usage-settings"
    >
      {error && <p role="alert" className={settingsError}>{error}</p>}

      <UsagePlanLimits quotas={quotas} refreshing={refreshing} missed={missed} />

      <SettingsSection title="Tokens used" meta={summary ? `Since ${summary.since} (UTC)` : undefined} actions={period}>
        {summary?.noLines && (
          <p className={`${settingsHelp} py-2`} data-testid="usage-no-lines">
            {summary.linesRecorded
              ? 'No usage recorded for this period yet.'
              : 'No usage recorded for this period. Usage is recorded while Logging is on, with core:usage on at Info or more detail.'}
          </p>
        )}
        {Object.values(PROVIDER_DESCRIPTORS).map((p) => (
          <SettingsField key={p.id} label={p.displayName}
            help={summary ? providerUsageText(p.id, summary.providers.find((row) => row.id === p.id)?.usage, summary.linesRecorded) : error ? 'Tokens not reported. Usage could not be read.' : 'Reading…'}
            testId={`usage-tokens-${p.id}`} />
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
        Input includes cached input and cache writes.
      </p>
    </SettingsPage>
  );
}
