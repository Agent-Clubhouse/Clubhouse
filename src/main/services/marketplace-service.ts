import { inspectPluginInstall, pluginPayloadDigest } from './plugin-install-identity';
import * as fs from 'fs';
import { validateManifest } from '../../shared/manifest-validator';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { app } from 'electron';
import { appLog } from './log-service';
import { createSettingsStore } from './settings-store';
import { listCustomMarketplaces } from './custom-marketplace-service';
import type { MarketplaceSettings } from '../../shared/types';
import type {
  MarketplaceRegistry,
  MarketplaceFeatured,
  MarketplaceFetchResult,
  MarketplaceInstallRequest,
  MarketplaceInstallResult,
  CustomMarketplace,
  MarketplacePluginWithSource,
} from '../../shared/marketplace-types';
import { isPermissionList, SUPPORTED_REGISTRY_VERSION } from '../../shared/marketplace-types';
import { isValidPluginId } from '../../shared/manifest-validator';
import { assertCustomMarketplaceUrl } from '../../shared/custom-marketplace-url';
import { REMOVED_PLUGIN_PERMISSIONS } from '../../shared/removed-plugin-features';
import { isRetiredPlugin, retiredPluginMessage } from '../../shared/retired-plugins';
import { tel } from '../telemetry/facade';
import type { SpanHandle } from '../telemetry/types';
import { byteSizeBucket, classifyFetchError, flowClassifyingThrows } from '../telemetry/workspace';
import { ATTR } from '../../shared/telemetry/attributes';
import { errorText } from '../../shared/error-text';
import { keyedSerialQueue } from '../util/serial-queue';

const REGISTRY_URL =
  'https://raw.githubusercontent.com/Agent-Clubhouse/Clubhouse-Workshop/main/registry/registry.json';
const FEATURED_URL =
  'https://raw.githubusercontent.com/Agent-Clubhouse/Clubhouse-Workshop/main/registry/featured.json';
const PREVIEW_REGISTRY_URL =
  'https://raw.githubusercontent.com/Agent-Clubhouse/Clubhouse-Workshop/main/registry/preview-registry.json';

const marketplaceSettingsStore = createSettingsStore<MarketplaceSettings>('marketplace-settings.json', {
  showBetaPlugins: false,
}, undefined, { audit: { key: 'marketplace' } });

export const getMarketplaceSettings = marketplaceSettingsStore.get;
export const saveMarketplaceSettings = marketplaceSettingsStore.save;

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const FETCH_TIMEOUT_MS = 30_000; // 30 seconds for registry/metadata fetches
const MAX_REGISTRY_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const DOWNLOAD_TIMEOUT_MS = 60_000; // 60 seconds for plugin zip downloads

let registryCache: { data: MarketplaceFetchResult; fetchedAt: number } | null = null;

/** Per-custom-marketplace cache keyed by marketplace id */
const customRegistryCache = new Map<string, { data: MarketplaceRegistry; fetchedAt: number }>();

/** What a cache entry holds, or undefined once it is due to be fetched again. */
function freshData<T>(entry: { data: T; fetchedAt: number } | null | undefined): T | undefined {
  return entry && Date.now() - entry.fetchedAt < CACHE_TTL_MS ? entry.data : undefined;
}

/** @internal Reset cache — exported for tests only. */
export function _resetCache(): void {
  registryCache = null;
  customRegistryCache.clear();
}

function getCommunityPluginsDir(): string {
  return path.join(app.getPath('home'), '.clubhouse', 'plugins');
}

/** A registry as it was fetched, refused unless it has a list of plugins, so a bad one is never kept. */
function checkedRegistry(raw: unknown): MarketplaceRegistry {
  const plugins = (raw as { plugins?: unknown } | null)?.plugins;
  if (!Array.isArray(plugins) || !plugins.every((plugin) => plugin !== null && typeof plugin === 'object')) {
    throw new Error("The marketplace's registry has no valid list of plugins. Ask the people who run it to fix it.");
  }
  return raw as MarketplaceRegistry;
}

export async function fetchRegistry(): Promise<MarketplaceFetchResult> {
  return flowClassifyingThrows('clubhouse.marketplace.fetch_registry', { attrs: [ATTR.registryKind('official')] },
    (span) => fetchOfficialRegistry(span), classifyFetchError);
}

async function fetchOfficialRegistry(span: SpanHandle): Promise<MarketplaceFetchResult> {
  // Return cached if fresh
  const cached = freshData(registryCache);
  if (cached) {
    span.set(ATTR.cacheHit(true));
    return cached;
  }
  span.set(ATTR.cacheHit(false));

  appLog('marketplace', 'info', 'Fetching plugin registry');

  const registryRes = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  span.set(ATTR.httpStatusCode(registryRes.status));
  if (!registryRes.ok) {
    throw new Error(`Failed to fetch registry: ${registryRes.status} ${registryRes.statusText}`);
  }
  const registry = checkedRegistry(await registryRes.json());

  let featured: MarketplaceFeatured | null = null;
  try {
    const featuredRes = await fetch(FEATURED_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (featuredRes.ok) {
      featured = await featuredRes.json();
    }
  } catch {
    // telemetry-exempt: the featured list is optional; logged locally
    // Featured list is optional — non-fatal
    appLog('marketplace', 'warn', 'Could not fetch featured.json');
  }

  const result: MarketplaceFetchResult = { registry, featured };
  registryCache = { data: result, fetchedAt: Date.now() };

  appLog('marketplace', 'info', `Registry loaded: ${registry.plugins.length} plugin(s)`);
  return result;
}

/**
 * Fetch a custom marketplace registry from its URL.
 * The URL should point to a registry.json following the same schema as the official registry.
 */
export async function fetchCustomRegistry(marketplace: CustomMarketplace): Promise<MarketplaceFetchResult> {
  // The marketplace name and URL are never sent (spec §4.11).
  return flowClassifyingThrows('clubhouse.marketplace.fetch_registry', { attrs: [ATTR.registryKind('custom')] },
    (span) => fetchCustomRegistryNow(marketplace, span), classifyFetchError);
}

/**
 * Fetch a custom marketplace's registry. Redirects are followed one at a time,
 * so every address is checked before it is requested. The timeout covers the
 * whole chain.
 */
async function fetchCustomMarketplaceFile(url: string): Promise<Response> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let currentUrl = url;
  for (let redirects = 0; redirects <= MAX_REGISTRY_REDIRECTS; redirects++) {
    assertCustomMarketplaceUrl(currentUrl);
    const res = await fetch(currentUrl, { redirect: 'manual', signal });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers?.get?.('location');
    if (!location) throw new Error('Custom marketplace redirected without saying where.');
    currentUrl = new URL(location, currentUrl).toString();
  }
  throw new Error(`Custom marketplace redirected more than ${MAX_REGISTRY_REDIRECTS} times.`);
}

async function fetchCustomRegistryNow(marketplace: CustomMarketplace, span: SpanHandle): Promise<MarketplaceFetchResult> {
  // The saved list can be edited by hand, so the URL is checked again here. A
  // refused entry stays listed with this error, so it can still be removed.
  assertCustomMarketplaceUrl(marketplace.url);

  // Check cache
  const cached = freshData(customRegistryCache.get(marketplace.id));
  if (cached) {
    span.set(ATTR.cacheHit(true));
    return { registry: cached, featured: null };
  }
  span.set(ATTR.cacheHit(false));

  appLog('marketplace', 'info', `Fetching custom registry: ${marketplace.name} (${marketplace.url})`);

  const registryRes = await fetchCustomMarketplaceFile(marketplace.url);
  span.set(ATTR.httpStatusCode(registryRes.status));
  if (!registryRes.ok) {
    throw new Error(`Failed to fetch custom registry "${marketplace.name}": ${registryRes.status} ${registryRes.statusText}`);
  }
  const registry = checkedRegistry(await registryRes.json());

  if (registry.version > SUPPORTED_REGISTRY_VERSION) {
    appLog('marketplace', 'warn', `Custom registry "${marketplace.name}" uses version ${registry.version}, client supports ${SUPPORTED_REGISTRY_VERSION}`);
  }

  customRegistryCache.set(marketplace.id, { data: registry, fetchedAt: Date.now() });

  appLog('marketplace', 'info', `Custom registry "${marketplace.name}" loaded: ${registry.plugins.length} plugin(s)`);
  return { registry, featured: null };
}

/** The marketplaces listed besides the official one: the person's own, and the preview one while it is on. */
export async function additionalMarketplaces(): Promise<CustomMarketplace[]> {
  const customs = await listCustomMarketplaces();
  return getMarketplaceSettings().showBetaPlugins
    ? [...customs, { id: '_preview', name: 'Preview plugins', url: PREVIEW_REGISTRY_URL, enabled: true }]
    : customs;
}

interface CustomRegistryResult extends MarketplaceFetchResult {
  marketplace: CustomMarketplace;
  error?: string;
}

/**
 * Fetch the official registry plus all enabled custom marketplaces.
 * Returns a unified list of plugins with source marketplace tags.
 */
export async function fetchAllRegistries(customMarketplaces: CustomMarketplace[]): Promise<{
  official: MarketplaceFetchResult;
  custom: CustomRegistryResult[];
  allPlugins: MarketplacePluginWithSource[];
}> {
  // Fetch official registry
  const official = await fetchRegistry();

  // Tag official plugins. Retired Workshop plugins (#2756) are left out of
  // every listing, so they can't be found, installed or offered as updates.
  const allPlugins: MarketplacePluginWithSource[] = official.registry.plugins
    .filter((p) => !isRetiredPlugin(p.id))
    .map((p): MarketplacePluginWithSource => ({ ...p }));

  // Track plugin IDs to avoid duplicates (official takes precedence)
  const seenIds = new Set(allPlugins.map((p) => p.id));

  // Fetch enabled custom registries in parallel
  const custom = await Promise.all(customMarketplaces.filter((m) => m.enabled).map(async (marketplace): Promise<CustomRegistryResult> => {
    try {
      return { marketplace, ...await fetchCustomRegistry(marketplace) };
    } catch (err) {
      // telemetry-exempt: logged; the registry's error is returned to the marketplace view
      const error = errorText(err);
      appLog('marketplace', 'warn', `Failed to fetch custom registry "${marketplace.name}": ${error}`);
      return { marketplace, registry: { version: 1, updated: '', plugins: [] }, featured: null, error };
    }
  }));

  // Add non-duplicate plugins with source tags
  for (const { marketplace, registry } of custom) {
    for (const plugin of registry.plugins) {
      if (seenIds.has(plugin.id) || isRetiredPlugin(plugin.id)) continue;
      seenIds.add(plugin.id);
      allPlugins.push({ ...plugin, marketplaceId: marketplace.id, marketplaceName: marketplace.name });
    }
  }

  return { official, custom, allPlugins };
}

/**
 * Resolve the install directory for `pluginId`, refusing anything that is not
 * a valid plugin id or would not land directly inside `pluginsDir`.
 */
function resolvePluginInstallDir(pluginsDir: string, pluginId: string): string {
  if (!isValidPluginId(pluginId)) {
    throw new Error(`Invalid plugin id: ${JSON.stringify(pluginId)}`);
  }
  if (isRetiredPlugin(pluginId)) throw new Error(retiredPluginMessage(pluginId));
  const root = path.resolve(pluginsDir);
  const pluginDir = path.resolve(root, pluginId);
  if (path.dirname(pluginDir) !== root) {
    throw new Error(`Plugin path escapes plugins directory: ${pluginId}`);
  }
  return pluginDir;
}

type InstallStage = Parameters<typeof ATTR.installFailureStage>[0];

/** Where an install got to and how big the download was, for telemetry. */
interface InstallTrack {
  /** Undefined while the release is looked up, which has no stage of its own. */
  stage: InstallStage | undefined;
  bytes: number;
}

export interface MarketplaceInstallExecution {
  check(): void;
  progress?(phase: 'downloading' | 'verifying' | 'extracting' | 'installing'): void;
  expected: { api: number; permissions: string[]; installedIdentity: string | null };
}
const installLocks = keyedSerialQueue();
/** Exact bounded installed tree identity, resolved on the host; never accepts renderer paths. */
export function marketplacePluginInstallPath(pluginId: string): string { return resolvePluginInstallDir(getCommunityPluginsDir(), pluginId); }
export function installedPluginIdentity(pluginId: string): string | null {
  const dir = resolvePluginInstallDir(getCommunityPluginsDir(), pluginId);
  try { return inspectPluginInstall(dir).identity; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(dir)) return null;
    throw new Error('installed_plugin_identity_unavailable');
  }
}

/**
 * Install a marketplace plugin, measured as `clubhouse.plugin.install`
 * (spec §4.11): the failure stage and download size bucket, never the id
 * (hashed) or the asset URL.
 */
export function installPlugin(req: MarketplaceInstallRequest, execution?: MarketplaceInstallExecution): Promise<MarketplaceInstallResult> {
  return installLocks(req.pluginId, () => installPluginMeasured(req, execution));
}
async function installPluginMeasured(req: MarketplaceInstallRequest, execution?: MarketplaceInstallExecution): Promise<MarketplaceInstallResult> {
  const track: InstallTrack = { stage: 'invalid_id', bytes: 0 };
  return tel.flow('clubhouse.plugin.install', {
    attrs: [ATTR.pluginRef('other'), ATTR.pluginIdHash(req.pluginId), ATTR.pluginOrigin('marketplace')],
  }, async (span) => {
    const result = await installPluginNow(req, track, execution);
    if (track.bytes > 0) span.set(ATTR.sizeBucket(byteSizeBucket(track.bytes)));
    if (!result.success && track.stage) span.set(ATTR.installFailureStage(track.stage));
    return result;
  }, { classify: (r) => (r.success ? 'ok' : { error: 'install_failed' }) });
}

/** A release as the registry it is installed from lists it. */
interface ListedRelease {
  assetUrl: string;
  sha256: string;
  api: number;
  permissions: string[];
}

/**
 * The release `req` names, from the registries fetched in the last few minutes, or undefined when none of them
 * lists that exact artifact. A custom marketplace may list a release under an official plugin's id: that is how it
 * offers its own build of one, and the plugin id alone doesn't say which marketplace a release came from.
 *
 * A listing is passed over, with the reason in `refusal`, when it leaves out the API version or the permissions, or
 * when they aren't the ones `req` says the person was shown. A custom registry is unchecked JSON, and the archive can
 * only be compared with what its listing says. An empty permissions list says it asks for none.
 */
function findFetchedRelease(req: MarketplaceInstallRequest, marketplaces: CustomMarketplace[]): { release?: ListedRelease; refusal?: string } {
  const fetched = [
    { source: 'the official marketplace', registry: freshData(registryCache)?.registry },
    ...marketplaces.map((m) => ({ source: `the marketplace "${m.name}"`, registry: freshData(customRegistryCache.get(m.id)) })),
  ];
  let refusal: string | undefined;
  for (const { source, registry } of fetched) {
    if (!Array.isArray(registry?.plugins)) continue;
    for (const plugin of registry.plugins) {
      if (plugin?.id !== req.pluginId) continue;
      const release = plugin.releases?.[req.version];
      if (typeof release?.asset !== 'string' || typeof release.sha256 !== 'string') continue;
      if (release.asset !== req.assetUrl || release.sha256 !== req.sha256) continue;
      if (typeof release.api !== 'number' || !isPermissionList(release.permissions)) {
        refusal ??= `its listing in ${source} is incomplete: it needs both a plugin API version and a list of permissions. Ask the people who run that marketplace to complete it, then try again.`;
        continue;
      }
      if ((req.api !== undefined && req.api !== release.api)
        || (req.permissions && sortedList(req.permissions) !== sortedList(release.permissions))) {
        refusal ??= `its listing in ${source} changed after you opened the marketplace. Reopen the marketplace to see what the plugin asks for now, then try again.`;
        continue;
      }
      return { release: {
        assetUrl: release.asset,
        sha256: release.sha256,
        api: release.api,
        // Validation drops these from the manifest, so drop them here too.
        permissions: release.permissions.filter((p) => !(REMOVED_PLUGIN_PERMISSIONS as readonly string[]).includes(p)),
      } };
    }
  }
  return { refusal };
}

/**
 * The listed release `req` names. When no registry fetched in the last few minutes has it, they are fetched, and
 * the other marketplaces are waited for only when the official one doesn't list it. Throws when none lists it.
 */
async function resolveListedRelease(req: MarketplaceInstallRequest): Promise<ListedRelease> {
  const marketplaces = (await additionalMarketplaces()).filter((m) => m.enabled);
  const known = findFetchedRelease(req, marketplaces).release;
  if (known) return known;
  const others = Promise.allSettled(marketplaces.map((m) => fetchCustomRegistry(m)));
  const [official] = await Promise.allSettled([fetchRegistry()]);
  const early = findFetchedRelease(req, marketplaces).release;
  if (early) return early;
  const fetches = [official, ...await others];
  const { release, refusal } = findFetchedRelease(req, marketplaces);
  if (release) return release;
  const failed = fetches.find((f): f is PromiseRejectedResult => f.status === 'rejected');
  throw new Error(`${req.pluginId} ${req.version} wasn't installed, because ${refusal ?? (failed
    ? `a plugin marketplace that may list it couldn't be loaded: ${errorText(failed.reason)}. Check your connection, then try again.`
    : 'no plugin marketplace you use lists this exact release. Reopen the marketplace or check for plugin updates, then try again.')}`);
}

const sortedList = (values: readonly string[]): string => JSON.stringify([...values].sort());

/**
 * Why a downloaded archive's manifest can't be installed for `req`, or null
 * when it can. validateManifest also refuses reserved ids and unsupported
 * plugin API versions.
 */
function archiveManifestError(raw: unknown, req: MarketplaceInstallRequest, expected: Pick<ListedRelease, 'api' | 'permissions'>): string | null {
  const { valid, manifest, errors } = validateManifest(raw);
  if (!valid || !manifest) return `Downloaded plugin has an invalid manifest.json: ${errors.join('; ')}`;
  if (manifest.id !== req.pluginId) {
    return `Downloaded plugin manifest has id "${manifest.id}", expected "${req.pluginId}"`;
  }
  if (manifest.version !== req.version) {
    return `Downloaded plugin manifest has version "${manifest.version}", expected "${req.version}"`;
  }
  if (manifest.engine.api !== expected.api) {
    return `Downloaded plugin manifest uses plugin API ${manifest.engine.api}, but its listing says ${expected.api}`;
  }
  if (sortedList(manifest.permissions ?? []) !== sortedList(expected.permissions)) {
    return 'Downloaded plugin manifest permissions do not match its listing';
  }
  return null;
}

async function installPluginNow(req: MarketplaceInstallRequest, track: InstallTrack, execution?: MarketplaceInstallExecution): Promise<MarketplaceInstallResult> {
  const { pluginId } = req;

  const pluginsDir = getCommunityPluginsDir();
  let pluginDir: string;
  let release: ListedRelease;
  try {
    pluginDir = resolvePluginInstallDir(pluginsDir, pluginId);
    track.stage = undefined;
    // A reviewed release was read from the registries on this computer just before this.
    release = execution ? { ...req, ...execution.expected } : await resolveListedRelease(req);
  } catch (err: unknown) {
    // telemetry-exempt: logged as an error and returned as a refused install
    const message = errorText(err);
    appLog('marketplace', 'error', `Refusing to install plugin: ${message}`);
    return { success: false, error: message };
  }

  const { assetUrl, sha256 } = release;

  execution?.check();
  if (execution && installedPluginIdentity(pluginId) !== execution.expected.installedIdentity) return { success: false, error: 'stale_installed_plugin' };

  appLog('marketplace', 'info', `Installing plugin: ${pluginId} from ${assetUrl}`);

  // Everything is downloaded, extracted and validated in a fresh staging
  // directory. It lives beside (not inside) the plugins root so plugin
  // discovery never sees a half-installed plugin, and on the same volume so
  // the final swap is a rename. Failure cleanup only ever removes this
  // staging directory — the existing install is untouched until the new one
  // is fully validated.
  const stagingRoot = path.join(path.dirname(pluginsDir), '.plugin-staging');
  await fsp.mkdir(pluginsDir, { recursive: true });
  await fsp.mkdir(stagingRoot, { recursive: true });
  const stagingDir = await fsp.mkdtemp(path.join(stagingRoot, `${pluginId}-`));
  const tmpZipPath = path.join(stagingDir, `${pluginId}.tmp.zip`);
  const extractDir = path.join(stagingDir, 'plugin');
  const backupDir = path.join(stagingDir, 'previous');
  let preserveStaging = false;

  try {
    execution?.check(); execution?.progress?.('downloading');
    // 1. Download the zip
    track.stage = 'download_http';
    const res = await fetch(assetUrl, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
      return { success: false, error: `Download failed: ${res.status} ${res.statusText}` };
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    track.bytes = buffer.length;

    execution?.check(); execution?.progress?.('verifying');
    // 2. Verify SHA-256
    track.stage = 'integrity';
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (hash !== sha256) {
      return { success: false, error: `Integrity check failed: expected ${sha256}, got ${hash}` };
    }

    execution?.check(); execution?.progress?.('extracting');
    // 3. Write zip to the staging directory
    track.stage = 'extract';
    await fsp.writeFile(tmpZipPath, buffer);

    // 4. Extract using adm-zip (cross-platform, no shell dependency)
    await fsp.mkdir(extractDir, { recursive: true });
    const { default: AdmZip } = await import(/* webpackChunkName: "adm-zip" */ 'adm-zip');
    const zip = new AdmZip(tmpZipPath);
    zip.extractAllTo(extractDir, true);

    // 5. If the zip extracted into a single subdirectory, hoist its contents up
    let hoistedPrefix = '';
    const entries = await fsp.readdir(extractDir);
    if (entries.length === 1) {
      const singleDir = path.join(extractDir, entries[0]);
      const singleStat = await fsp.stat(singleDir);
      if (singleStat.isDirectory()) {
        hoistedPrefix = `${entries[0]}/`;
        const innerEntries = await fsp.readdir(singleDir);
        for (const e of innerEntries) {
          await fsp.rename(path.join(singleDir, e), path.join(extractDir, e));
        }
        await fsp.rmdir(singleDir);
      }
    }

    // 6. Verify manifest.json exists
    track.stage = 'no_manifest';
    try {
      await fsp.access(path.join(extractDir, 'manifest.json'));
    } catch {
      // telemetry-exempt: returned as a failed install the caller shows
      return { success: false, error: 'Downloaded plugin does not contain a manifest.json' };
    }

    // Every install and update checks the archive's own manifest before anything is swapped.
    const raw: unknown = JSON.parse(await fsp.readFile(path.join(extractDir, 'manifest.json'), 'utf8'));
    const manifestError = archiveManifestError(raw, req, release);
    if (manifestError) {
      appLog('marketplace', 'error', `Refusing to install ${pluginId}: ${manifestError}`);
      return { success: false, error: execution ? 'reviewed_artifact_manifest_mismatch' : manifestError };
    }

    if (execution) {
      execution.check();
      if (installedPluginIdentity(pluginId) !== execution.expected.installedIdentity) return { success: false, error: 'stale_installed_plugin' };
    }
    execution?.progress?.('installing');
    // 7. Write .marketplace marker so the client knows this was installed from the marketplace
    track.stage = 'swap';
    await fsp.writeFile(path.join(extractDir, '.marketplace'), '', 'utf-8');

    if (execution) {
      const expectedFiles: Array<[string, string]> = [];
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const name = entry.entryName.startsWith(hoistedPrefix) ? entry.entryName.slice(hoistedPrefix.length) : entry.entryName;
        if (!name || path.isAbsolute(name) || name.split(/[\\/]/).some(p => p === '..') || name.includes('\0')) throw new Error('unsupported_plugin_archive');
        if (name !== '.marketplace') expectedFiles.push([name, crypto.createHash('sha256').update(entry.getData()).digest('hex')]);
      }
      expectedFiles.push(['.marketplace', crypto.createHash('sha256').update('').digest('hex')]);
      const approved = inspectPluginInstall(extractDir);
      if (approved.payloadDigest !== pluginPayloadDigest(expectedFiles)) throw new Error('reviewed_artifact_bytes_mismatch');
      execution.check();
      if (installedPluginIdentity(pluginId) !== execution.expected.installedIdentity) return { success: false, disposition: 'not-committed', error: 'stale_installed_plugin' };
      let hadPrevious = false; let published = false;
      try {
        try { fs.renameSync(pluginDir, backupDir); hadPrevious = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        execution.check();
        if (inspectPluginInstall(extractDir).identity !== approved.identity) throw new Error('reviewed_artifact_bytes_mismatch');
        fs.renameSync(extractDir, pluginDir); published = true;
        const installed = inspectPluginInstall(pluginDir);
        if (installed.rootIdentity !== approved.rootIdentity || installed.payloadDigest !== approved.payloadDigest) throw new Error('published_artifact_mismatch');
        execution.check();
        return { success: true, disposition: 'committed', installedIdentity: installed.identity };
      } catch { // telemetry-exempt: the returned disposition distinguishes refused and uncertain publication without exposing paths.
        if (published) {
          appLog('marketplace', 'warn', 'Reviewed marketplace plugin publication disposition uncertain', { meta: { pluginId, disposition: 'unknown' } });
          preserveStaging = true;
          return { success: false, disposition: 'unknown', error: 'marketplace_publication_unknown' };
        }
        if (hadPrevious) {
          try { fs.renameSync(backupDir, pluginDir); } catch {
            // telemetry-exempt: the returned unknown disposition tells the caller the restore is uncertain
            appLog('marketplace', 'warn', 'Reviewed marketplace plugin restore disposition uncertain', { meta: { pluginId, disposition: 'unknown' } });
            preserveStaging = true;
            return { success: false, disposition: 'unknown', error: 'marketplace_restore_unknown' };
          }
        }
        appLog('marketplace', 'warn', 'Reviewed marketplace plugin install refused before commit', { meta: { pluginId, disposition: 'not-committed' } });
        return { success: false, disposition: 'not-committed', error: 'marketplace_precommit_refused' };
      }
    }

    // 8. Swap into place: move the old install aside, move the new one in,
    //    and restore the old one if the second move fails.
    let hadPrevious = false;
    try {
      await fsp.rename(pluginDir, backupDir);
      hadPrevious = true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    try {
      await fsp.rename(extractDir, pluginDir);
    } catch (err: unknown) {
      if (hadPrevious) {
        try {
          await fsp.rename(backupDir, pluginDir);
        } catch (restoreErr: unknown) {
          // telemetry-exempt: logged as an error; staging is preserved for recovery and the install error is rethrown
          appLog('marketplace', 'error', `Failed to restore previous install of ${pluginId} from ${backupDir}: ${errorText(restoreErr)}`);
          // Leave the staging directory (and the backup in it) for manual recovery.
          preserveStaging = true;
          track.stage = 'restore';
        }
      }
      throw err;
    }

    appLog('marketplace', 'info', `Plugin ${pluginId} installed successfully`);
    return { success: true };
  } catch (err: unknown) {
    // telemetry-exempt: logged as an error and returned as a failed install
    const message = errorText(err);
    appLog('marketplace', 'error', `Failed to install ${pluginId}: ${message}`);
    return { success: false, error: message };
  } finally {
    // Clean up the staging directory (temp zip, failed extraction, or the
    // superseded previous install after a successful swap).
    if (!preserveStaging) {
      try { await fsp.rm(stagingDir, { recursive: true, force: true }); } catch {
        // telemetry-exempt: staging cleanup is best effort after the result is decided
        appLog('marketplace', 'warn', 'Failed to clean up marketplace staging directory', { meta: { pluginId } });
      }
    }
  }
}
