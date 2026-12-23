// ── Marketplace registry types ────────────────────────────────────────
// Mirrors the JSON schema from Agent-Clubhouse/Clubhouse-Workshop registry

export interface MarketplaceRelease {
  api: number;
  asset: string;
  sha256: string;
  permissions: string[];
  size: number;
}

/** Whether a listing's permissions are a list of names. A registry is unchecked JSON, so it can hold anything. */
export function isPermissionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((permission) => typeof permission === 'string');
}

export interface MarketplacePlugin {
  id: string;
  name: string;
  description: string;
  author: string;
  official: boolean;
  repo: string;
  path: string;
  tags: string[];
  latest: string;
  releases: Record<string, MarketplaceRelease>;
}

export interface MarketplaceRegistry {
  version: number;
  updated: string;
  plugins: MarketplacePlugin[];
}

export interface MarketplaceFeaturedEntry {
  id: string;
  reason: string;
}

export interface MarketplaceFeatured {
  version: number;
  updated: string;
  featured: MarketplaceFeaturedEntry[];
}

// ── IPC request/response types ───────────────────────────────────────

export interface MarketplaceFetchResult {
  registry: MarketplaceRegistry;
  featured: MarketplaceFeatured | null;
}

export interface MarketplaceInstallRequest {
  pluginId: string;
  version: string;
  assetUrl: string;
  sha256: string;
  /** The API version and permissions the person was shown. An install is refused when the listing says otherwise. */
  api?: number;
  permissions?: string[];
}

export interface MarketplaceInstallResult {
  success: boolean;
  disposition?: 'not-committed' | 'committed' | 'unknown';
  installedIdentity?: string;
  error?: string;
}

// ── Plugin update types ─────────────────────────────────────────────

export interface PluginUpdateInfo {
  pluginId: string;
  pluginName: string;
  currentVersion: string;
  latestVersion: string;
  assetUrl: string;
  sha256: string;
  size: number;
  api: number;
  /** What the new version's listing says it asks for, when it says so. */
  permissions?: string[];
}

/** An update exists but requires an API version the host app doesn't support. */
export interface IncompatiblePluginUpdate {
  pluginId: string;
  pluginName: string;
  currentVersion: string;
  latestVersion: string;
  requiredApi: number;
}

export interface PluginUpdateCheckResult {
  updates: PluginUpdateInfo[];
  incompatibleUpdates: IncompatiblePluginUpdate[];
  checkedAt: string;
}

export interface PluginUpdateRequest {
  pluginId: string;
}

export interface PluginUpdateResult {
  success: boolean;
  pluginId: string;
  newVersion?: string;
  error?: string;
}

export interface PluginUpdatesStatus {
  updates: PluginUpdateInfo[];
  /** Updates that require an API version the host app doesn't support. */
  incompatibleUpdates: IncompatiblePluginUpdate[];
  checking: boolean;
  lastCheck: string | null;
  /** pluginId -> 'downloading' | 'installing' | 'reloading' */
  updating: Record<string, string>;
  error: string | null;
}

/** The registry schema version the client understands. */
export const SUPPORTED_REGISTRY_VERSION = 1;

/**
 * Plugin API versions the host app can load: every version a published
 * Workshop release still uses (#2757).
 */
export const SUPPORTED_PLUGIN_API_VERSIONS = [0.7, 0.8, 0.9];

/** API versions that loaded before Clubhouse 1.0 and were removed then (#2757, #1676). */
export const REMOVED_PLUGIN_API_VERSIONS: readonly number[] = [0.5, 0.6];

/**
 * Deprecated API versions that still load but will be removed in a future release.
 * Maps version number to a removal target version string. None today.
 */
export const DEPRECATED_PLUGIN_API_VERSIONS: Record<number, string> = {};

/** "0.7, 0.8 or 0.9" */
function listVersions(versions: readonly number[]): string {
  if (versions.length <= 1) return versions.join('');
  return `${versions.slice(0, -1).join(', ')} or ${versions[versions.length - 1]}`;
}

/** The refusal for a plugin whose `engine.api` this Clubhouse can't load, naming the version. */
export function unsupportedPluginApiMessage(api: number): string {
  const supported = listVersions(SUPPORTED_PLUGIN_API_VERSIONS);
  if (REMOVED_PLUGIN_API_VERSIONS.includes(api)) {
    return `This plugin uses plugin API ${api}, which was removed in Clubhouse 1.0. Clubhouse loads plugins built for API ${supported}. Install an update built for one of those, or ask the plugin's author for one.`;
  }
  return `This plugin uses plugin API ${api}, which this version of Clubhouse can't load. Clubhouse loads plugins built for API ${supported}.`;
}

// ── Custom marketplace types ─────────────────────────────────────────

export interface CustomMarketplace {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

export interface CustomMarketplaceAddRequest {
  name: string;
  url: string;
}

export interface CustomMarketplaceRemoveRequest {
  id: string;
}

export interface CustomMarketplaceToggleRequest {
  id: string;
  enabled: boolean;
}

/**
 * Extended fetch result that includes plugins from all registries
 * (official + custom), each tagged with their source marketplace.
 */
export interface MarketplacePluginWithSource extends MarketplacePlugin {
  /** Which marketplace this plugin came from. undefined = official. */
  marketplaceId?: string;
  /** Display name of the source marketplace. */
  marketplaceName?: string;
}
