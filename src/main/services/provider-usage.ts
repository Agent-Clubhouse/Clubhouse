/** Existing Dispatcher API, using the shared pure projection without changing collection. */
import type { ProviderUsageReport } from '../../shared/provider-usage';
import { projectProviderUsage } from '../../shared/provider-usage-report';
import type { UsageSummaryDays } from '../../shared/usage-summary';
import { readUsageSummary } from './usage-summary';

export async function readProviderUsage(days: UsageSummaryDays): Promise<ProviderUsageReport> {
  // Preserve the original read, cache/backoff, wire shape and read-time semantics.
  const summary = await readUsageSummary(days);
  return projectProviderUsage(summary, new Date().toISOString(), days);
}
