import type { ContextWindowOptions } from '../context-window';
import { hasAsciiControl } from '../ascii-control';
import { providerDescriptor } from '../providers/descriptors';
/** What was sent on a successful SDK open, not provider activation evidence. */
export interface ContextRequest {
  provider: 'copilot-cli';
  operation: 'create' | 'resume';
  model: string | null;
  configuredModel: string | null;
  tier: string | null;
}
export function isContextRequest(value: unknown): value is ContextRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const text = (x: unknown) => x === null || typeof x === 'string' && x.length > 0 && x.length <= 512 && !hasAsciiControl(x);
  return Object.keys(v).every(k => ['provider', 'operation', 'model', 'configuredModel', 'tier'].includes(k))
    && typeof v.provider === 'string' && providerDescriptor(v.provider)?.fixedChatDriver === 'copilot_sdk' && (v.operation === 'create' || v.operation === 'resume') && text(v.model) && text(v.configuredModel) && text(v.tier);
}

/** Confirm a named tier only with an unambiguous SDK catalog mapping for this model. */
export function contextRequestState(saved: string | null, configuredModel: string | null, currentModel: string | null, request: ContextRequest | null, options?: ContextWindowOptions | null, tokenLimit?: number | null): 'active' | 'waiting' | 'not confirmed' {
  if (!request || request.configuredModel !== configuredModel || request.model !== currentModel) return 'not confirmed';
  if (saved !== request.tier) return 'waiting';
  if (saved && options?.configurable && options.kind === 'tier' && tokenLimit && options.choices.filter(c => c.tokens === tokenLimit).length === 1
    && options.choices.some(c => c.id === saved && c.tokens === tokenLimit)) return 'active';
  return 'not confirmed';
}
