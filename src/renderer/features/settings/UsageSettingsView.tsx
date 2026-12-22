/**
 * App settings, Usage (docs/usage-attribution.md): each provider's plan
 * limits, and the tokens Clubhouse's agents used, from the local usage log.
 * Opening the page shows the limits it last showed and asks each CLI again;
 * nothing is sent anywhere.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { autoReserve, isAutoReserveProvider, type AutoBudgetPolicy } from '../../../shared/helper-auto-budget';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { Button } from '../../components/Button';
import type { UsageSummary, UsageSummaryDays } from '../../../shared/usage-summary';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { isQuotaAnswer, loadShownQuotas, nextShownQuota, saveShownQuotas } from './usage-quota-cache';
import { providerUsageText, roleName, usageText } from './usage-format';
import { UsageBurnChart } from './UsageBurnChart';
import { PLAN_PROVIDERS, UsagePlanLimits } from './UsagePlanLimits';

/**
 * The page's plan limits and token totals. Opening the page, and Refresh, ask
 * each CLI for its limits; that same answer also brings the token totals.
 */
function useUsage(days: UsageSummaryDays) {
  const [refreshId, setRefreshId] = useState(0);
  const [quotas, setQuotas] = useState(loadShownQuotas);
  const [refreshing, setRefreshing] = useState(true);
  const [missed, setMissed] = useState<ReadonlySet<string>>(new Set());
  const missedAt = useRef(new Map<string, number>());
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedDays = useRef(days);
  const lastAsked = useRef(0);
  const lastShown = useRef(0);

  /** One read of the token totals. Its answer counts only for the period still selected, and never over a later read's. */
  const askTokens = useCallback((forDays: UsageSummaryDays) => {
    const id = ++lastAsked.current;
    const counts = () => forDays === selectedDays.current && id > lastShown.current;
    return {
      show: (loaded: UsageSummary) => {
        if (!counts()) return;
        lastShown.current = id;
        setSummary(loaded);
        setError(null);
      },
      // Shown on the page.
      fail: (err: unknown) => { if (counts()) setError(`Couldn’t read usage. ${err instanceof Error ? err.message : String(err)}`); },
    };
  }, []);

  const take = useCallback((loaded: UsageSummary) => {
    const now = Date.now();
    const answered = loaded.providers.filter((p) => isQuotaAnswer(p.quota));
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
    const forDays = selectedDays.current;
    const read = askTokens(forDays);
    window.clubhouse.app.getUsageSummary(forDays, { refreshQuota: true }).then(
      (loaded) => {
        if (!alive) return;
        read.show(loaded);
        take(loaded);
        const unread = loaded.providers.filter((p) => p.quotaKind === 'reader' && !isQuotaAnswer(p.quota)).map((p) => p.id);
        missedAt.current = new Map(unread.map((id) => [id, Date.now()]));
        setMissed(new Set(unread));
        setRefreshing(false);
      },
      // The page says the limits couldn’t be refreshed.
      (err: unknown) => {
        if (!alive) return;
        read.fail(err);
        missedAt.current = new Map(PLAN_PROVIDERS.map((p) => [p.id, Date.now()]));
        setMissed(new Set(PLAN_PROVIDERS.map((p) => p.id)));
        setRefreshing(false);
      },
    );
    return () => { alive = false; };
  }, [take, askTokens, refreshId]);

  useEffect(() => {
    let alive = true;
    selectedDays.current = days;
    setError(null);
    const read = askTokens(days);
    window.clubhouse.app.getUsageSummary(days).then(
      (loaded) => {
        if (!alive) return;
        read.show(loaded);
        take(loaded);
      },
      (err: unknown) => { if (alive) read.fail(err); },
    );
    return () => { alive = false; };
  }, [days, take, askTokens]);

  const refresh = () => { setError(null); setRefreshing(true); setRefreshId((id) => id + 1); };
  return { quotas, refreshing, missed, summary, error, refresh };
}

export function UsageSettingsView() {
  const [reservePolicy, setReservePolicy] = useState<AutoBudgetPolicy | null>(null);
  useEffect(() => {
    let alive = true;
    if (window.clubhouse.app.getHelperRouting) void window.clubhouse.app.getHelperRouting().then(
      (settings) => { if (alive) setReservePolicy(settings.autoBudget?.policy ?? null); },
      // telemetry-exempt: optional reserve context; quota readings remain available
      () => {},
    );
    return () => { alive = false; };
  }, []);
  const enabled = useOrchestratorStore((s) => s.enabled);
  const [selected, setSelected] = useState('summary');
  const providers = PLAN_PROVIDERS.filter((p) => enabled.includes(p.id));
  const tabs = [{ id: 'summary', name: 'Summary' }, ...providers];
  const active = tabs.some((t) => t.id === selected) ? selected : 'summary';
  const visibleIds = active === 'summary' ? enabled : [active];
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const { quotas, refreshing, missed, summary, error, refresh } = useUsage(days);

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

  const activeTabInfo = active === 'summary' ? undefined : providers.find((p) => p.id === active);
  const activeProvider = active === 'summary' ? undefined : summary?.providers.find((p) => p.id === active);
  const usageNote = providerDescriptor(active)?.usageNote;
  const activeCeiling = active !== 'summary' && reservePolicy?.enabled && isAutoReserveProvider(active)
    ? 100 - autoReserve(reservePolicy.reserves, active)
    : undefined;

  return (
    <SettingsPage
      title="Usage"
      actions={<Button kind="ghost" onClick={refresh} disabled={refreshing}>Refresh</Button>}
      description="Plan limits as each CLI reports them, and the tokens your agents used. Read from this computer only."
      testId="usage-settings"
    >
      {error && <p className={settingsError}>{error}</p>}

      <div role="tablist" aria-label="Usage providers" className="flex gap-2 mb-4">
        {tabs.map((tab, index) => <button key={tab.id} id={`usage-tab-${tab.id}`} role="tab"
          aria-selected={active === tab.id} aria-controls={`usage-panel-${tab.id}`} tabIndex={active === tab.id ? 0 : -1}
          className="px-3 py-2 rounded aria-selected:bg-surface-1"
          onClick={() => setSelected(tab.id)} onKeyDown={(event) => {
            let next: number;
            if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
            else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = tabs.length - 1;
            else return;
            event.preventDefault();
            setSelected(tabs[next].id);
            document.getElementById(`usage-tab-${tabs[next].id}`)?.focus();
          }}>{tab.name}</button>)}
      </div>
      <div role="tabpanel" id={`usage-panel-${active}`} aria-labelledby={`usage-tab-${active}`} tabIndex={0}>
      <UsagePlanLimits quotas={quotas} refreshing={refreshing} missed={missed} providerIds={visibleIds} reservePolicy={reservePolicy} />
      {active !== 'summary' && activeTabInfo && (
        <SettingsSection title="Burn history" meta="Last 15 days">
          <UsageBurnChart
            key={active}
            providerName={activeTabInfo.name}
            quotaKind={activeProvider?.quotaKind ?? activeTabInfo.quotaKind}
            series={activeProvider?.quotaHistory}
            ceiling={activeCeiling}
          />
        </SettingsSection>
      )}
      {usageNote && <p className={settingsHelp}>{usageNote}</p>}

      <SettingsSection title="Tokens used" meta={summary ? `Since ${summary.since} (UTC)` : undefined} actions={period}>
        {summary?.noLines && (
          <p className={`${settingsHelp} py-2`} data-testid="usage-no-lines">
            {summary.linesRecorded
              ? 'No usage recorded for this period yet.'
              : 'No usage recorded for this period. Usage is recorded while Logging is on, with core:usage on at Info or more detail.'}
          </p>
        )}
        {summary?.providers.filter((p) => visibleIds.includes(p.id)).map((p) => (
          <SettingsField key={p.id} label={p.name} help={providerUsageText(p.usage, summary.linesRecorded)} testId={`usage-tokens-${p.id}`} />
        ))}
        {active === 'summary' && summary && !summary.noLines && summary.otherProviders.map((p) => (
          <SettingsField key={p.provider} label={p.provider} help={usageText(p)} />
        ))}
      </SettingsSection>

      {active === 'summary' && summary && !summary.noLines && (
        <SettingsSection title="By role">
          {summary.roles.map((r) => (
            <SettingsField key={r.role} label={roleName(r.role)} help={usageText(r)} testId={`usage-role-${r.role}`} />
          ))}
        </SettingsSection>
      )}

      {active !== 'summary' && !summary?.noLines && (
        <SettingsSection title="By role">
          {activeProvider?.roles !== undefined ? (
            activeProvider.roles.length > 0 ? (
              activeProvider.roles.map((r) => (
                <SettingsField key={r.role} label={roleName(r.role)} help={usageText(r)} testId={`usage-role-${r.role}`} />
              ))
            ) : (
              <p className={settingsHelp} data-testid="usage-provider-roles-empty">
                No role-attributed turns logged for {activeTabInfo?.name ?? active} in this period.
              </p>
            )
          ) : (
            <p className={settingsHelp}>Provider-specific role breakdown is unavailable from this summary. Global role totals are available in Summary.</p>
          )}
        </SettingsSection>
      )}
      </div>
      <p className={`${settingsHelp} mt-4`}>
        Copilot and Antigravity terminal runs aren’t counted. Input includes cached input and cache writes.
      </p>
    </SettingsPage>
  );
}
