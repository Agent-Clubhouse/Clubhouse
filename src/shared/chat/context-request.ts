import { hasAsciiControl } from '../ascii-control';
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
    && v.provider === 'copilot-cli' && (v.operation === 'create' || v.operation === 'resume') && text(v.model) && text(v.configuredModel) && text(v.tier);
}

/** Named tiers cannot be confirmed by a numeric token limit. */
export function contextRequestState(saved: string | null, configuredModel: string | null, currentModel: string | null, request: ContextRequest | null): 'waiting' | 'not confirmed' {
  if (!request || request.configuredModel !== configuredModel || request.model !== currentModel) return 'not confirmed';
  return saved !== request.tier ? 'waiting' : 'not confirmed';
}
