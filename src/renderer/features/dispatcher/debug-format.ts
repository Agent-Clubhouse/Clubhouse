/**
 * Pure formatting helpers for Dispatcher debug rows, stream headers and Inspector (#4757).
 * Kept free of React/Electron imports for deterministic testing.
 */
import type { InspectorHelperStatus } from '../../../shared/dispatcher-inspector';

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

export function formatHelperStatus(status: InspectorHelperStatus): string {
  switch (status) {
    case 'running': return 'Running';
    case 'sleeping': return 'Sleeping';
    case 'disposed': return 'Disposed';
  }
}
