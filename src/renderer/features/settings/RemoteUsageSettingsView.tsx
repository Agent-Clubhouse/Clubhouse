/** A paired computer's usage page: its plan limits and its totals. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { USAGE_SUMMARY_DAYS, type UsageSummary, type UsageSummaryDays } from '../../../shared/usage-summary';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { useUIStore } from '../../stores/uiStore';
import { SettingsBlock, settingsError, SettingsField, settingsHelp, SettingsPage, SettingsSection } from './SettingsLayout';
import { PLAN_PROVIDERS, UsagePlanLimits } from './UsagePlanLimits';
import type { RemotePageProps } from './remotePageParts';
import { roleName, usageText } from './usage-format';
import { isQuotaAnswer, nextShownQuota, type ShownQuotas } from './usage-quota-cache';

export function RemoteUsageSettingsView(props: RemotePageProps) {
  // Reset before painting another host or pairing generation. Remote evidence
  // lives only here; it never shares this computer's persisted quota cache.
  return <RemoteUsageSettingsContent key={`${props.fingerprint}:${props.generation}`} {...props} />;
}

function RemoteUsageSettingsContent({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);
  const [days, setDays] = useState<UsageSummaryDays>(1);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotas, setQuotas] = useState<ShownQuotas>({});
  const [missed, setMissed] = useState<ReadonlySet<string>>(new Set());
  const usageAttemptRef = useRef(0);
  const missedAt = useRef(new Map<string, number>());

  const loadSummary = useCallback(async (targetDays: UsageSummaryDays, refreshQuota = false) => {
    if (!connected) return;
    const attempt = ++usageAttemptRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await window.clubhouse.annexClient.appGetUsageSummary(
        fingerprint,
        targetDays,
        refreshQuota ? { refreshQuota: true } : undefined,
      );
      if (attempt !== usageAttemptRef.current) return;
      setSummary(data);
      setQuotas((before) => {
        const next = { ...before };
        for (const provider of data.providers) {
          const shown = nextShownQuota(before[provider.id], provider.quota, Date.now(), provider);
          if (shown) next[provider.id] = shown;
        }
        return next;
      });
      const unread = PLAN_PROVIDERS.filter((p) => p.quotaKind === 'reader'
        && !isQuotaAnswer(data.providers.find((answer) => answer.id === p.id)?.quota)).map((p) => p.id);
      for (const id of unread) missedAt.current.set(id, Date.now());
      // A period change can return the same cached evidence after a failed
      // refresh. Keep its warning until an explicit retry or newer evidence.
      setMissed((before) => new Set([
        ...[...before].filter((id) => !data.providers.some((p) => p.id === id && isQuotaAnswer(p.quota)
          && (refreshQuota || Date.parse(p.quota?.asOf ?? '') > (missedAt.current.get(id) ?? -Infinity)))),
        ...unread,
      ]));
    } catch {
      // telemetry-exempt: the host usage read failure is shown as an error on the page.
      if (attempt !== usageAttemptRef.current) return;
      missedAt.current = new Map(PLAN_PROVIDERS.map((p) => [p.id, Date.now()]));
      setMissed(new Set(PLAN_PROVIDERS.map((p) => p.id)));
      setError(`Could not read usage summary on ${hostName}.`);
    } finally {
      if (attempt === usageAttemptRef.current) setLoading(false);
    }
  }, [fingerprint, hostName, connected]);

  useEffect(() => {
    usageAttemptRef.current++;
    setSummary(null);
    setError(null);
    if (connected) void loadSummary(days, false);
    return () => { usageAttemptRef.current++; };
  }, [fingerprint, connected, generation, days, loadSummary]);

  return (
    <SettingsPage
      title="Usage"
      description="Provider quota and token use."
      actions={(
        <Button kind="ghost" disabled={!connected || loading} onClick={() => void loadSummary(days, true)}>
          Refresh
        </Button>
      )}
      testId="remote-usage-settings"
    >
      <UsagePlanLimits remote quotas={quotas} refreshing={loading} missed={missed} />

      <SettingsSection title="Provider usage summary">
        <SettingsField label="Window">
          <div role="radiogroup" aria-label="Usage window" className="flex gap-1">
            {USAGE_SUMMARY_DAYS.map((d) => (
              <Button
                key={d}
                kind={days === d ? 'primary' : 'ghost'}
                disabled={!connected}
                onClick={() => setDays(d)}
              >
                {d === 1 ? 'Today' : `Last ${d} days`}
              </Button>
            ))}
          </div>
        </SettingsField>

        <SettingsBlock>
          {!connected && <p role="status" className={settingsHelp}>Reconnect to {hostName} to read its usage summary.</p>}
          {connected && loading && !summary && <p role="status" className={settingsHelp}>Reading usage summary from {hostName}…</p>}
          {error && <p role="alert" className={settingsError}>{error}</p>}
          {summary && (
            <div className={`space-y-3 ${textRole.compact}`}>
              {!summary.linesRecorded && (
                <p role="status" className={settingsHelp}>
                  Usage logging is currently off on {hostName}, so new turns are not being recorded.
                </p>
              )}
              {summary.noLines && (
                <p role="status" className={settingsHelp}>
                  No usage lines were found on {hostName} since {summary.since}.
                </p>
              )}
              {summary.providers.map((provider) => (
                <SettingsField
                  key={provider.id}
                  label={provider.name}
                  help={provider.usage ? usageText(provider.usage) : 'No recorded turns in this period.'}
                />
              ))}
              {summary.roles.length > 0 && (
                <SettingsSection title="By role">
                  {summary.roles.map((row) => (
                    <SettingsField key={row.role} label={roleName(row.role)} help={usageText(row)} />
                  ))}
                </SettingsSection>
              )}
            </div>
          )}
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Available remotely">
        <SettingsField label="Dispatcher usage" help={`Today's reported Dispatcher usage for ${hostName} is on its Dispatcher page.`}>
          <Button kind="ghost" onClick={() => setSettingsSubPage('dispatcher')}>Open Dispatcher</Button>
        </SettingsField>
        <SettingsField label="Provider quota" help={`Helper provider quota for ${hostName} is on its Smart routing page.`}>
          <Button kind="ghost" onClick={() => setSettingsSubPage('smart-selection')}>Open Smart routing</Button>
        </SettingsField>
      </SettingsSection>
    </SettingsPage>
  );
}
