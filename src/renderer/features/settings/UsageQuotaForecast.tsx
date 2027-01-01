/** Reset pacing and forecasts for the shown providers, beside their plan limits. From cached readings. */
import { useEffect, useState } from 'react';
import type { UsageInsights } from '../../../shared/usage-ledger';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { textRole } from '../../components/typography';
import { settingsHelp } from './SettingsLayout';

const providerName = (id: string): string => providerDescriptor(id)?.displayName ?? id;
const ratio = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const percentage = (n: number | null): string => n === null ? '—' : ratio.format(n / 100);
const clock = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

export function UsageQuotaForecast({ providerIds, quotaRefreshing }: { providerIds: readonly string[]; quotaRefreshing: boolean }) {
  const [insights, setInsights] = useState<UsageInsights>();

  useEffect(() => {
    const bridge = window.clubhouse.app.usageLedger;
    if (!bridge) return;
    let current = true;
    // Pacing doesn't depend on the period, so ask for the smallest one.
    void bridge({ operation: 'read', query: { timeframe: 'today' } }).then(
      (reply) => { if (current) setInsights(reply.dashboard?.insights); },
      // telemetry-exempt: main reports the failure; the plan limits above stand on their own
      () => { if (current) setInsights(undefined); },
    );
    return () => { current = false; };
  }, [quotaRefreshing]);

  const rows = insights?.quotaPacing.filter((row) => providerIds.includes(row.provider)) ?? [];
  const hints = insights?.advisorySignals.autoRuleHints.filter((hint) => providerIds.includes(hint.provider)) ?? [];
  if (rows.length === 0 && hints.length === 0) return null;
  const windowName = (window: 'weekly' | 'fiveHour') => window === 'weekly' ? 'Weekly' : '5-hour';
  const windows = [...new Set(rows.map((row) => windowName(row.window)))].join(' and ');
  return (
    <div className="mt-2" data-testid="usage-quota-forecast">
      {hints.map((hint) => (
        <p key={hint.provider} className={settingsHelp}>{hint.kind === 'review_preference'
          ? `Review Auto preferences for ${providerName(hint.provider)} before its weekly reset.`
          : `Consider ${providerName(hint.provider)} for Auto helpers while its weekly headroom is available.`}</p>
      ))}
      {rows.length > 0 && (
        <details className={textRole.compact}>
          <summary className="cursor-pointer focus-ring rounded-sm">{windows} reset pacing and forecast</summary>
          <ul>
            {rows.map((row) => (
              <li key={`${row.provider}-${row.window}`} className="py-2 mt-1 border-t border-surface-1">
                <div>{providerName(row.provider)} · {windowName(row.window)}</div>
                <div className="text-ctp-subtext1">{percentage(row.usedPercent)} used · {percentage(row.pacePercent)} even pace · resets {clock(row.resetsAt)}</div>
                <div className="text-ctp-subtext1">
                  {row.burnPerHour !== null && `${row.burnPerHour.toFixed(2)} points per hour · `}
                  {row.projectedExhaustionAt !== null ? `Runs out around ${clock(row.projectedExhaustionAt)}`
                    : row.projectedRemainingPercent !== null ? `${percentage(row.projectedRemainingPercent)} left at reset` : 'Not enough readings yet'}
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
