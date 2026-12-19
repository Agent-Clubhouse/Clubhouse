/**
 * Which chat driver and which providers Scribe passes use, asked of the same
 * sources every other caller uses: the chat-driver registry and the built-in
 * provider ids. No table of CLI ids lives here (#5481).
 */
import type { ChatDriverId } from '../../../shared/chat/capabilities';
import { BUILTIN_PROVIDER_IDS, isExperimentalProvider } from '../../../shared/providers/descriptors';
import { resolveChatDriver } from '../agent-runtime/chat-drivers';

/**
 * The driver label for usage accounting of a Scribe pass on `provider`: the
 * default chat driver registered for that CLI (what a chat start would try
 * first), so Codex, Copilot and Antigravity runs are counted with their own
 * driver's rules. A provider with no registered chat driver (unknown id, or
 * Antigravity before its registration gate opens) runs no chat events for the
 * tracker to count; it is labelled `claude_agent_sdk`, the pre-#5481 default.
 */
export function scribeUsageDriverFor(provider: string): ChatDriverId {
  return resolveChatDriver(provider)?.id ?? 'claude_agent_sdk';
}

/** Providers tried first, in order, when a minimum-level provider is needed. */
const PREFERRED_MINIMUM_PROVIDERS: readonly string[] = ['codex-cli', 'claude-code'];

/**
 * Providers tried for a Scribe pass's minimum-level model when none is named or
 * enabled: the preferred ones, then the other built-in providers in their
 * listed order. Experimental providers stay out unless the user enabled them
 * (the enabled list is tried before this one).
 */
export const SCRIBE_FALLBACK_PROVIDER_IDS: readonly string[] = [
  ...PREFERRED_MINIMUM_PROVIDERS,
  ...BUILTIN_PROVIDER_IDS.filter((id) => !PREFERRED_MINIMUM_PROVIDERS.includes(id) && !isExperimentalProvider(id)),
];
