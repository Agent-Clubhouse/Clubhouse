/**
 * Which URLs a custom marketplace registry may use: `https:` anywhere, or
 * `http:` on this computer's loopback address for local development.
 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Why `url` can't be a custom marketplace registry, or null when it can. */
export function customMarketplaceUrlError(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // telemetry-exempt: the reason is returned to the caller
    return 'Custom marketplace URL is not a valid URL.';
  }
  if (parsed.protocol === 'https:') return null;
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return null;
  return 'Custom marketplace URLs must use https://. http:// is only accepted for localhost.';
}

/** Throws when `url` can't be a custom marketplace registry. */
export function assertCustomMarketplaceUrl(url: string): void {
  const error = customMarketplaceUrlError(url);
  if (error) throw new Error(error);
}
