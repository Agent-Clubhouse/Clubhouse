import { createHash, randomUUID } from 'crypto';
import type { MarketplacePluginWithSource, MarketplaceInstallRequest } from '../../shared/marketplace-types';
import { DEPRECATED_PLUGIN_API_VERSIONS, SUPPORTED_PLUGIN_API_VERSIONS } from '../../shared/marketplace-types';
import { ALL_PLUGIN_PERMISSIONS } from '../../shared/plugin-types';
import { isValidPluginId } from '../../shared/manifest-validator';
import type { MarketplaceRuntime, MarketplaceWarning, RemoteMarketplaceCatalog, RemoteMarketplaceEntry, RemoteMarketplaceIntent, RemoteMarketplaceOperation } from '../../shared/annex-marketplace';
import type { MarketplaceInstallExecution } from './marketplace-service';
export class MarketplaceRefusal extends Error { constructor(public code: string) { super(code); } }
interface Installed { id: string; version: string; identity: string; }
interface Candidate { display: RemoteMarketplaceEntry; request: MarketplaceInstallRequest; identity: string | null; seal: string; }
export interface MarketplaceHostDeps {
  catalog(): Promise<MarketplacePluginWithSource[]>;
  installed(): Promise<Installed[]>;
  runtime(operation: string, action: 'inspect' | 'install-refresh' | 'update-refresh', pluginId?: string, check?: () => void, version?: string): Promise<MarketplaceRuntime>;
  install(request: MarketplaceInstallRequest, execution: MarketplaceInstallExecution): Promise<{ success: boolean; error?: string; disposition?: 'not-committed' | 'committed' | 'unknown'; installedIdentity?: string }>;
  identity?(pluginId: string): string | null;
  now?(): number;
}
const safeText = (v: unknown, n: number) => typeof v === 'string' ? v.slice(0, n) : '';
const idValid = (s: unknown) => typeof s === 'string' && /^[a-z0-9-]{1,128}$/.test(s) && isValidPluginId(s);
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const warningsFor = (runtime: MarketplaceRuntime | null, id: string): MarketplaceWarning[] => {
  if (!runtime) return ['runtime-unavailable'];
  const result: MarketplaceWarning[] = [];
  if (runtime.safeMode) result.push('safe-mode');
  if (!runtime.externalEnabled) result.push('external-plugins-disabled');
  const p = runtime.plugins.find(p => p.id === id);
  if (p?.status === 'pending-approval') result.push('pending-permissions');
  if (p?.status === 'errored') result.push('activation-failed');
  if (p?.status === 'incompatible') result.push('incompatible');
  if (p?.status === 'disabled') result.push('disabled');
  return result;
};
interface Review { owner: string; candidate: Candidate; expires: number; }
interface Receipt { owner: string; review: string; result: RemoteMarketplaceOperation; expires: number; }
/** Only host-resolved catalog artifacts are executable. Reviews are bindings, never approval answers. */
export class AnnexMarketplace {
  private readonly reviews = new Map<string, Review>();
  private readonly operations = new Map<string, Receipt>();
  constructor(private readonly deps: MarketplaceHostDeps) {}
  private now() { return this.deps.now?.() ?? Date.now(); }
  private prune() {
    for (const [key, r] of this.reviews) if (r.expires < this.now()) this.reviews.delete(key);
    for (const [key, r] of this.operations) if (r.result.state !== 'running' && r.expires < this.now()) this.operations.delete(key);
  }
  private async candidates(): Promise<Candidate[]> {
    const [plugins, installed] = await Promise.all([this.deps.catalog(), this.deps.installed()]);
    if (plugins.length > 1000 || installed.length > 1000) throw new MarketplaceRefusal('marketplace_too_large');
    return plugins.flatMap(plugin => {
      if (!idValid(plugin.id)) return [];
      const release = plugin.releases?.[plugin.latest];
      if (!release || typeof release.asset !== 'string' || !/^[a-f0-9]{64}$/i.test(release.sha256) || !Array.isArray(release.permissions) || release.permissions.length > 128 || release.permissions.some(p => !ALL_PLUGIN_PERMISSIONS.includes(p as never)) || !Number.isFinite(release.size) || release.size < 0) return [];
      const current = installed.find(p => p.id === plugin.id);
      const permissions = [...release.permissions];
      const identity = current?.identity ?? null;
      const request = { pluginId: plugin.id, version: plugin.latest, assetUrl: release.asset, sha256: release.sha256 };
      const display: RemoteMarketplaceEntry = { id: plugin.id, name: safeText(plugin.name, 200), description: safeText(plugin.description, 2000), author: safeText(plugin.author, 200), version: safeText(plugin.latest, 80), api: release.api, size: release.size, permissions, source: plugin.marketplaceId ? 'Custom marketplace' : 'Official', installedVersion: current?.version ?? null, warnings: [], review: '', action: current ? current.version === plugin.latest ? null : 'update' : 'install' };
      if (identity === 'unavailable') { display.action = null; display.warnings.push('inspection-unavailable'); }
      if (!SUPPORTED_PLUGIN_API_VERSIONS.includes(release.api)) { display.warnings.push('incompatible'); display.action = null; }
      if (DEPRECATED_PLUGIN_API_VERSIONS[release.api]) display.warnings.push('deprecated');
      return [{ display, request, identity, seal: digest([request, identity, release.api, permissions, display.action, plugin.marketplaceId ?? null]) }];
    });
  }
  async catalog(owner: string, current: () => void): Promise<RemoteMarketplaceCatalog> {
    this.prune(); current();
    const [entries, runtime, installed] = await Promise.all([this.candidates(), this.deps.runtime(randomUUID(), 'inspect').catch((): MarketplaceRuntime | null => null), this.deps.installed()]);
    current();
    if (this.reviews.size + entries.length > 4000) throw new MarketplaceRefusal('marketplace_review_budget');
    for (const candidate of entries) {
      const review = randomUUID(); candidate.display.review = review;
      candidate.display.warnings.push(...warningsFor(runtime, candidate.display.id));
      this.reviews.set(review, { owner, candidate, expires: this.now() + 5 * 60000 });
    }
    if (installed.length > 1000) throw new MarketplaceRefusal('marketplace_too_large');
    const result: RemoteMarketplaceCatalog = { protocol: 1, installedPlugins: installed.filter(p => idValid(p.id)).map(p => ({ id: p.id, version: safeText(p.version, 80), warnings: [...warningsFor(runtime, p.id), ...(p.identity === 'unavailable' ? ['inspection-unavailable' as const] : [])] })), entries: entries.map(c => c.display), warnings: runtime ? [...(runtime.safeMode ? ['safe-mode' as const] : []), ...(!runtime.externalEnabled ? ['external-plugins-disabled' as const] : [])] : ['runtime-unavailable'] };
    if (Buffer.byteLength(JSON.stringify(result)) > 3 * 1024 * 1024) throw new MarketplaceRefusal('marketplace_too_large');
    return result;
  }
  status(owner: string, id: string): RemoteMarketplaceOperation {
    this.prune(); const record = this.operations.get(id);
    if (!record || record.owner !== owner) throw new MarketplaceRefusal('marketplace_outcome_unknown');
    return structuredClone(record.result);
  }
  async submit(owner: string, intent: RemoteMarketplaceIntent, current: () => void): Promise<RemoteMarketplaceOperation> {
    this.prune(); current();
    if (!intent || typeof intent.operation !== 'string' || !/^[a-f0-9-]{36}$/.test(intent.operation) || typeof intent.review !== 'string') throw new MarketplaceRefusal('invalid_marketplace_intent');
    const existing = this.operations.get(intent.operation);
    if (existing) {
      if (existing.owner !== owner || existing.review !== intent.review) throw new MarketplaceRefusal('marketplace_intent_conflict');
      return structuredClone(existing.result); // A repeated request only queries its original outcome.
    }
    const review = this.reviews.get(intent.review);
    if (!review || review.owner !== owner) throw new MarketplaceRefusal('marketplace_review_expired');
    if (!review.candidate.display.action) throw new MarketplaceRefusal('marketplace_action_unavailable');
    if ([...this.operations.values()].some(r => r.result.pluginId === review.candidate.display.id && r.result.state === 'running')) throw new MarketplaceRefusal('marketplace_plugin_busy');
    if (this.operations.size >= 64 || [...this.operations.values()].filter(r => r.result.state === 'running').length >= 8) throw new MarketplaceRefusal('marketplace_operation_budget');
    const result: RemoteMarketplaceOperation = { operation: intent.operation, pluginId: review.candidate.display.id, version: review.candidate.display.version, state: 'running', phase: 'resolving', warnings: [] };
    const receipt = { owner, review: intent.review, result, expires: this.now() + 15 * 60000 };
    this.operations.set(intent.operation, receipt);
    this.reviews.delete(intent.review); // One host-reviewed human click intent, never reinterpret it as the latest release.
    void this.perform(receipt, review.candidate, current);
    return structuredClone(result);
  }
  private async perform(receipt: Receipt, reviewed: Candidate, current: () => void) {
    const r = receipt.result;
    try {
      const fresh = (await this.candidates()).find(c => c.display.id === reviewed.display.id && c.seal === reviewed.seal);
      current();
      if (!fresh) throw new MarketplaceRefusal('marketplace_review_stale');
      if ([...this.operations.values()].some(x => x !== receipt && x.result.pluginId === r.pluginId && x.result.state === 'running')) throw new MarketplaceRefusal('marketplace_plugin_busy');
      const installed = await this.deps.install(reviewed.request, {
        check: current,
        expected: { api: reviewed.display.api, permissions: reviewed.display.permissions, installedIdentity: reviewed.identity },
        progress: phase => { r.phase = phase; },
      });
      if (installed.disposition === 'unknown') { r.state = 'unknown'; r.warnings = []; r.error = 'marketplace_publication_unknown'; return; }
      if (!installed.success) throw new MarketplaceRefusal(installed.error === 'stale_installed_plugin' || installed.error === 'reviewed_artifact_manifest_mismatch' ? installed.error : 'marketplace_install_failed');
      r.phase = 'refreshing';
      const refreshFence = () => { current(); if (this.deps.identity && (!installed.installedIdentity || this.deps.identity(r.pluginId) !== installed.installedIdentity)) throw new MarketplaceRefusal('marketplace_installed_artifact_changed'); };
      // Refresh is host-local; the existing loader owns permission escalation and activation gates.
      try { refreshFence(); const runtime = await this.deps.runtime(r.operation, reviewed.display.action === 'update' ? 'update-refresh' : 'install-refresh', r.pluginId, refreshFence, r.version); r.warnings = warningsFor(runtime, r.pluginId); r.state = 'installed'; }
      catch { /* telemetry-exempt: the plugin is installed; a failed refresh is reported as installed-reload-needed. */ r.state = 'installed-reload-needed'; r.warnings = [...reviewed.display.warnings, 'reload-needed']; try { current(); } catch { /* telemetry-exempt: a retired authority is recorded on the receipt as unknown, with a closed error code. */ r.state = 'unknown'; r.warnings = []; r.error = 'marketplace_authority_retired_after_publication'; } }
    } catch (error) { /* telemetry-exempt: the failure is recorded on the receipt with a closed error code; no native detail leaves the host. */ r.state = 'failed'; r.error = error instanceof MarketplaceRefusal ? error.code : 'marketplace_host_failed'; }
    finally { r.phase = 'complete'; receipt.expires = this.now() + 15 * 60000; }
  }
}
