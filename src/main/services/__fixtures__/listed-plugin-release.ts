/** Installs need a registry that lists the release. This lists one in the official registry, then installs it. */
import type { MarketplaceInstallRequest, MarketplaceInstallResult } from '../../../shared/marketplace-types';
import { _resetCache, fetchRegistry, installPlugin } from '../marketplace-service';

/** Makes the official registry fetched so far list only this release. The suite's own `fetch` isn't asked. */
export async function listRelease(req: MarketplaceInstallRequest, details: Record<string, unknown> = {}): Promise<void> {
  const registry = { version: 1, updated: '', plugins: [
    { id: req.pluginId, latest: req.version, releases: { [req.version]: { asset: req.assetUrl, sha256: req.sha256, api: 0.9, permissions: ['storage'], size: 1, ...details } } },
  ] };
  const suiteFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => (url.endsWith('/registry.json')
    ? { ok: true, status: 200, json: async () => registry } : { ok: false, status: 404 })) as unknown as typeof fetch;
  try {
    _resetCache();
    await fetchRegistry();
  } finally {
    globalThis.fetch = suiteFetch;
  }
}

export async function installListed(req: MarketplaceInstallRequest, details: Record<string, unknown> = {}): Promise<MarketplaceInstallResult> {
  await listRelease(req, details);
  return installPlugin(req);
}
