import { providerDescriptor } from '../../../shared/providers/descriptors';

/**
 * Format an orchestrator ID into a display label.
 * Prefers the displayName from the provided orchestrator list, falling back
 * to the built-in descriptor's display name, then to the raw ID.
 */
export function getOrchestratorLabel(
  orchId: string,
  allOrchestrators?: Array<{ id: string; shortName?: string; displayName?: string }>,
): string {
  const info = allOrchestrators?.find((o) => o.id === orchId);
  if (info) return info.displayName || info.shortName || orchId;
  return providerDescriptor(orchId)?.displayName || orchId;
}

/**
 * Format a model string into a display label.
 * Capitalizes the first letter (e.g., "sonnet" → "Sonnet").
 */
export function formatModelLabel(model: string | undefined): string {
  if (!model || model === 'default') return 'Default';
  return model.charAt(0).toUpperCase() + model.slice(1);
}
