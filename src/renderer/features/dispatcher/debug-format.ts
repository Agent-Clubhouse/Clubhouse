/**
 * Pure formatting helpers for Dispatcher debug rows, stream headers and Inspector (#4757).
 * Kept free of React/Electron imports for deterministic testing.
 */
import type {
  InspectorHelperStatus,
  InspectorScribeSpend,
  InspectorScribeStatus,
  InspectorScribeSummary,
} from '../../../shared/dispatcher-inspector';

/**
 * Compact provider, model and effort label (e.g. "Claude Code · sonnet · high").
 * Returns null when none of the three are known.
 */
export function formatModelBadge(
  provider: string | null,
  model: string | null,
  effort: string | null,
  providerName?: (id: string | null) => string,
): string | null {
  const resolvedProvider = provider ? (providerName ? providerName(provider) : provider) : null;
  const parts = [resolvedProvider, model, effort].filter((p): p is string => !!p && p.trim().length > 0);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Human-readable countdown for a scribe's `expiresAt` timestamp, or null if absent/invalid.
 */
export function formatExpiryCountdown(expiresAt: string | null | undefined, nowMs: number = Date.now()): string | null {
  if (!expiresAt) return null;
  const targetMs = Date.parse(expiresAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Expired';
  if (diffMs < 60_000) return '<1m left';
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m left`;
  const totalHours = Math.floor(diffMs / 3_600_000);
  const remMinutes = Math.floor((diffMs % 3_600_000) / 60_000);
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m left` : `${totalHours}h left`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h left` : `${days}d left`;
}

export function formatHelperStatus(status: InspectorHelperStatus): string {
  switch (status) {
    case 'running': return 'Running';
    case 'sleeping': return 'Sleeping';
    case 'disposed': return 'Disposed';
  }
}

export function formatScribeStatus(status: InspectorScribeStatus, running: boolean): string {
  if (running) return 'Running pass';
  switch (status) {
    case 'active': return 'Active';
    case 'paused': return 'Paused';
    case 'stopped': return 'Stopped';
    case 'expired': return 'Expired';
  }
}

const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** How far a scribe has got. A scribe whose episodes aren't counted can show its passes instead. */
export function formatScribeCounts(
  scribe: Pick<InspectorScribeSummary, 'cursor' | 'rawEventCount' | 'episodeCount' | 'lastPass' | 'openFindingsCount'>,
  passesInstead = false,
): string {
  return [
    `Cursor ${scribe.cursor}`,
    formatScribeRecordCounts(scribe),
    passesInstead && scribe.episodeCount === undefined && scribe.lastPass > 0 ? counted(scribe.lastPass, 'pass', 'passes') : null,
    counted(scribe.openFindingsCount, 'open finding'),
  ].filter(Boolean).join(', ');
}

/** The raw events and episodes a scribe has recorded, or '' when neither is counted. */
export function formatScribeRecordCounts({ rawEventCount, episodeCount }: Pick<InspectorScribeSummary, 'rawEventCount' | 'episodeCount'>): string {
  return [
    rawEventCount !== undefined ? counted(rawEventCount, 'raw event') : null,
    episodeCount !== undefined ? counted(episodeCount, 'episode') : null,
  ].filter(Boolean).join(', ');
}

/**
 * Direct scribe spend formatted per usage-attribution rules:
 * absent provider figures remain "unknown", never "0".
 */
export function formatScribeSpend(spend: InspectorScribeSpend): string {
  const turnsText = counted(spend.turns, 'turn');
  const hasAnyTokens = spend.inputTokens !== null
    || spend.outputTokens !== null
    || spend.cachedInputTokens !== null
    || spend.cacheWriteTokens !== null
    || spend.reasoningTokens !== null;
  if (!hasAnyTokens) {
    return `${turnsText}, tokens unknown`;
  }
  const parts: string[] = [turnsText];
  parts.push(spend.inputTokens !== null ? `${spend.inputTokens.toLocaleString()} input` : 'input unknown');
  parts.push(spend.outputTokens !== null ? `${spend.outputTokens.toLocaleString()} output` : 'output unknown');
  if (spend.cachedInputTokens !== null && spend.cachedInputTokens > 0) {
    parts.push(`${spend.cachedInputTokens.toLocaleString()} cached`);
  }
  if (spend.reasoningTokens !== null && spend.reasoningTokens > 0) {
    parts.push(`${spend.reasoningTokens.toLocaleString()} reasoning`);
  }
  return parts.join(', ');
}
