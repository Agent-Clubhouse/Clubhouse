/**
 * What voice keeps on disk for each provider, by provider id: voices, today's
 * seconds, accepted notices. Built and read from entries, never by computed
 * key: voice code reads and writes members by name only.
 */
const PROVIDER_ID = /^[a-z0-9_-]{1,64}$/;
const MAX_PROVIDERS = 16;

export function isProviderId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_ID.test(value);
}

/** The saved map, with only provider ids and what `clean` makes of their values; null drops one. */
export function cleanPerProvider<T>(raw: unknown, clean: (value: unknown, id: string) => T | null): Record<string, T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).slice(0, MAX_PROVIDERS).flatMap(([id, value]): Array<[string, T]> => {
    const kept = isProviderId(id) ? clean(value, id) : null;
    return kept === null ? [] : [[id, kept]];
  }));
}

export function forProvider<T>(saved: Record<string, T> | undefined, providerId: string): T | undefined {
  return Object.entries(saved ?? {}).find(([id]) => id === providerId)?.[1];
}

/** The map with one provider's value set, last. */
export function withProvider<T>(saved: Record<string, T> | undefined, providerId: string, value: T): Record<string, T> {
  return Object.fromEntries([...Object.entries(saved ?? {}).filter(([id]) => id !== providerId), [providerId, value]]);
}
