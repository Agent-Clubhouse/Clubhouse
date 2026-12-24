import type { ContextWindowOptions } from '../context-window';
import { providerDescriptor } from '../providers/descriptors';
import { closedRecord, isString, line, nullable, oneOf, type Checked } from '../shapes';

/** What was sent on a successful SDK open, not provider activation evidence. */
export const isContextRequest = closedRecord({
  provider: (value: unknown): value is 'copilot-cli' => isString(value) && providerDescriptor(value)?.fixedChatDriver === 'copilot_sdk',
  operation: oneOf('create', 'resume'),
  model: nullable(line(512)),
  configuredModel: nullable(line(512)),
  tier: nullable(line(512)),
});
export type ContextRequest = Checked<typeof isContextRequest>;

/** Confirm a named tier only with an unambiguous SDK catalog mapping for this model. */
export function contextRequestState(saved: string | null, configuredModel: string | null, currentModel: string | null, request: ContextRequest | null, options?: ContextWindowOptions | null, tokenLimit?: number | null): 'active' | 'waiting' | 'not confirmed' {
  if (!request || request.configuredModel !== configuredModel || request.model !== currentModel) return 'not confirmed';
  if (saved !== request.tier) return 'waiting';
  if (saved && options?.configurable && options.kind === 'tier' && tokenLimit && options.choices.filter(c => c.tokens === tokenLimit).length === 1
    && options.choices.some(c => c.id === saved && c.tokens === tokenLimit)) return 'active';
  return 'not confirmed';
}
