import type { OrchestratorProvider } from '../orchestrators/types';
import { getSettings } from './orchestrator-settings';

type Availability = Awaited<ReturnType<OrchestratorProvider['checkAvailability']>>;
type Provider = Pick<OrchestratorProvider, 'checkAvailability'>;
type Entry = { key: string; expires: number; pending: boolean; refresh: boolean; result: Promise<Availability> };
let entries = new WeakMap<Provider, Entry>();
const AVAILABLE_TTL_MS = 10_000;
const UNAVAILABLE_TTL_MS = 2_000;

/** Drop display observations, including pending ones, after an explicit installation change. */
export function invalidateProviderAvailabilityDisplay(): void {
  entries = new WeakMap<Provider, Entry>();
}

/**
 * A short-lived observation for settings pages only. Starts, Auto decisions and
 * installation checks must still call checkAvailability directly. In particular,
 * a cached success is never authority to launch a CLI.
 *
 * Model catalogs, presets, quota and agent settings are deliberately not cached
 * here: their own readers/invalidation continue to run on every page read.
 * A caller may retain its availability service as the probe while using the
 * resolved provider only as the stable cache identity.
 */
export async function providerAvailabilityForDisplay(
  provider: Provider,
  options: { refresh?: boolean; revision?: string; probe?: () => Promise<Availability> } = {},
): Promise<Availability> {
  // Settings are memory-backed. Changed preferences or the inherited lookup
  // environment must not reuse an observation from the previous configuration.
  const key = JSON.stringify([getSettings(), process.env.PATH, process.env.SHELL,
    process.env.CLUBHOUSE_TEST_CLI_BINARIES, options.revision]);
  const previous = entries.get(provider);
  const reusable = previous?.pending
    ? !options.refresh || previous.refresh
    : !options.refresh && previous?.expires > Date.now();
  if (previous?.key === key && reusable) {
    return { ...await previous.result };
  }
  const entry: Entry = { key, expires: 0, pending: true, refresh: options.refresh === true, result: undefined! };
  entry.result = Promise.resolve().then(() => options.probe ? options.probe() : provider.checkAvailability()).then((result) => {
    entry.pending = false;
    entry.expires = Date.now() + (result.available ? AVAILABLE_TTL_MS : UNAVAILABLE_TTL_MS);
    return { ...result };
  }, (error: unknown) => {
    // Preserve the caller's existing error/fallback path, and retry on next read.
    if (entries.get(provider) === entry) entries.delete(provider);
    throw error;
  });
  entries.set(provider, entry);
  return { ...await entry.result };
}
