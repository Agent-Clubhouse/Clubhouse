/** Public marketplace contract. Artifact URLs, plugin configuration and prompts never cross this boundary. */
export type MarketplaceWarning = 'incompatible' | 'deprecated' | 'pending-permissions' | 'activation-failed' | 'disabled' | 'safe-mode' | 'external-plugins-disabled' | 'runtime-unavailable' | 'reload-needed' | 'inspection-unavailable';
export interface MarketplaceRuntime {
  safeMode: boolean; externalEnabled: boolean;
  plugins: Array<{ id: string; version: string; status: 'registered' | 'activated' | 'disabled' | 'incompatible' | 'errored' | 'pending-approval' }>;
}
export interface RemoteMarketplaceEntry {
  id: string; name: string; description: string; author: string; version: string; api: number; size: number;
  permissions: string[]; source: string; installedVersion: string | null;
  warnings: MarketplaceWarning[]; review: string; action: 'install' | 'update' | null;
}
export interface RemoteMarketplaceCatalog {
  protocol: 1; installedPlugins: Array<{ id: string; version: string; warnings: MarketplaceWarning[] }>; entries: RemoteMarketplaceEntry[]; warnings: MarketplaceWarning[];
}
export interface RemoteMarketplaceIntent { operation: string; review: string; }
export interface RemoteMarketplaceOperation {
  operation: string; pluginId: string; version: string;
  state: 'running' | 'installed' | 'installed-reload-needed' | 'failed' | 'unknown';
  phase: 'resolving' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'refreshing' | 'complete';
  warnings: MarketplaceWarning[]; error?: string;
}
export interface MarketplaceHostTask { id: string; operation: string; pluginId?: string; version?: string; action: 'inspect' | 'install-refresh' | 'update-refresh'; }
export interface MarketplaceHostReply { id: string; operation: string; runtime: MarketplaceRuntime; refreshed: boolean; }
