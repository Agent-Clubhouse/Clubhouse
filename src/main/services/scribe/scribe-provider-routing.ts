/**
 * Which providers Scribe passes fall back to, taken from the built-in provider
 * ids every other caller uses. No table of CLI ids lives here (#5481).
 */
import { BUILTIN_PROVIDER_IDS, isExperimentalProvider } from '../../../shared/providers/descriptors';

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
