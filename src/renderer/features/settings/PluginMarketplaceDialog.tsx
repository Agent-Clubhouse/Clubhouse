import type { ReactNode } from 'react';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemotePluginMarketplaceDialog } from './RemotePluginMarketplaceDialog';
import { useState, useEffect, useMemo } from 'react';
import type {
  MarketplacePlugin,
  MarketplaceRelease,
  MarketplaceFeaturedEntry,
  MarketplaceFetchResult,
  CustomMarketplace,
  MarketplacePluginWithSource,
} from '../../../shared/marketplace-types';
import { isPermissionList, SUPPORTED_REGISTRY_VERSION } from '../../../shared/marketplace-types';
import { SUPPORTED_PLUGIN_API_VERSIONS, DEPRECATED_PLUGIN_API_VERSIONS } from '../../../shared/marketplace-types';
import { usePluginStore } from '../../plugins/plugin-store';
import { refreshCommunityPlugins } from '../../plugins/plugin-loader';
import { openProjectForPlugins } from '../../plugins/open-project';
import { acceptMorePermissions, acceptPermissions } from '../../plugins/accepted-permissions';
import { PERMISSION_DESCRIPTIONS, PERMISSION_RISK_LEVELS } from '../../../shared/plugin-types';
import type { PluginPermission, PermissionRiskLevel } from '../../../shared/plugin-types';
import { textRole } from '../../components/typography';
import { Spinner } from '../../components/Spinner';
import { Modal } from '../../components/Modal';
import { settingsInput, settingsHelp } from './SettingsLayout';
import { Button } from '../../components/Button';
import { moveTab } from '../../components/radioGroup';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const RISK_ORDER: Record<PermissionRiskLevel, number> = { safe: 0, elevated: 1, dangerous: 2 };

/** Plain-language risk words, matching the plugin detail page. */
const RISK_WORDS: Record<PermissionRiskLevel, string> = {
  safe: 'Read only',
  elevated: 'Can change things',
  dangerous: 'Can bypass safety',
};

const RISK_TEXT: Record<PermissionRiskLevel, string> = {
  safe: 'text-ctp-overlay1',
  elevated: 'text-ctp-subtext1',
  dangerous: 'text-ctp-error',
};

function sortPermissionsByRisk(perms: string[]): string[] {
  return [...perms].sort((a, b) => {
    const ra = PERMISSION_RISK_LEVELS[a as PluginPermission] ?? 'safe';
    const rb = PERMISSION_RISK_LEVELS[b as PluginPermission] ?? 'safe';
    return RISK_ORDER[rb] - RISK_ORDER[ra];
  });
}

// A registry is unchecked JSON, so an entry can leave out what its type says it has.
const latestRelease = (plugin: MarketplacePlugin): MarketplaceRelease | undefined => plugin.releases?.[plugin.latest];
const tagsOf = (plugin: MarketplacePlugin): string[] => (Array.isArray(plugin.tags) ? plugin.tags : []);
/** Whether a listing says what an install needs to know. An install refuses one that doesn't. */
const isComplete = (release: MarketplaceRelease | undefined): release is MarketplaceRelease =>
  typeof release?.api === 'number' && isPermissionList(release.permissions);
const INCOMPLETE_LISTING = "Can't be installed, because its marketplace listing is incomplete. It needs its latest release, with a plugin API version and a list of permissions.";

type FilterTab = 'all' | 'featured' | 'official';

interface PluginCardProps {
  plugin: MarketplacePluginWithSource;
  featured?: MarketplaceFeaturedEntry;
  installed: boolean;
  installing: boolean;
  onInstall: () => void;
  betaPlugin?: MarketplacePluginWithSource;
  installingBeta?: boolean;
  onInstallBeta?: () => void;
}

/** One line per permission, riskiest first. `notIn` names the release that doesn't ask for the ones in `added`. */
function PermissionRows({ permissions, added = [], notIn }: { permissions: string[]; added?: string[]; notIn?: string }) {
  return sortPermissionsByRisk(permissions).map((perm) => {
    const level = PERMISSION_RISK_LEVELS[perm as PluginPermission] ?? 'safe';
    return (
      <div key={perm} data-testid={`permission-row-${perm}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-h-[30px] py-1.5 border-t border-surface-0">
        <span className={`w-[190px] max-w-full flex-none break-words font-mono ${textRole.control}`}>{perm}</span>
        {/* Never cut short: this is what the person agrees to before an install. */}
        <span className={`flex-1 min-w-[180px] break-words leading-snug ${textRole.label}`}>
          {PERMISSION_DESCRIPTIONS[perm as PluginPermission] || 'Unknown permission'}
        </span>
        {added.includes(perm) && <span className={`flex-none ${textRole.compact} text-ctp-warning`}>Not in {notIn}</span>}
        <span className={`flex-none ${textRole.compact} ${RISK_TEXT[level]}`}>{RISK_WORDS[level]}</span>
      </div>
    );
  });
}

function PluginCard({ plugin, featured, installed, installing, onInstall, betaPlugin, installingBeta, onInstallBeta }: PluginCardProps) {
  const [showPerms, setShowPerms] = useState(false);
  const release = latestRelease(plugin);
  const complete = isComplete(release);
  const tags = tagsOf(plugin);
  const permissions = complete ? release.permissions : [];
  const compatible = complete && SUPPORTED_PLUGIN_API_VERSIONS.includes(release.api);
  const deprecatedRemoval = complete ? DEPRECATED_PLUGIN_API_VERSIONS[release.api] : undefined;
  const maxRisk = permissions.reduce<PermissionRiskLevel>((max, p) => {
    const r = PERMISSION_RISK_LEVELS[p as PluginPermission] ?? 'safe';
    return RISK_ORDER[r] > RISK_ORDER[max] ? r : max;
  }, 'safe');

  const meta = [
    plugin.official ? 'Official' : null,
    plugin.marketplaceName ?? null,
    plugin.latest,
    plugin.author ? `by ${plugin.author}` : null,
    typeof release?.size === 'number' ? formatBytes(release.size) : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="py-2.5 border-t border-surface-0" data-testid={`marketplace-plugin-${plugin.id}`}>
      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2 min-w-0 flex-wrap">
            <span className={textRole.label}>{plugin.name}</span>
            <span className={textRole.help}>{meta}</span>
          </div>
          <p className={`${textRole.body} text-ctp-subtext1 leading-snug break-words mt-0.5`}>{plugin.description}</p>
          {tags.length > 0 && (
            <p className={`${textRole.compact} text-ctp-overlay0 mt-px`}>{tags.join(', ')}</p>
          )}
          {featured && (
            <p className={`${textRole.caption} mt-0.5`}>{featured.reason}</p>
          )}
          {!complete && (
            <p className={`${textRole.error} mt-0.5`}>{INCOMPLETE_LISTING}</p>
          )}
          {complete && !compatible && (
            <p className={`${textRole.error} mt-0.5`}>
              Uses plugin API {release.api}, which this version of Clubhouse can&apos;t load.
            </p>
          )}
          {compatible && deprecatedRemoval && (
            <p className={`${textRole.compact} text-ctp-warning mt-0.5`}>
              Uses plugin API {release.api}, which stops loading in {deprecatedRemoval}.
            </p>
          )}
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <Button
            onClick={onInstall}
            disabled={installed || installing || !compatible}
            kind={installed ? 'quiet' : 'primary'}
          >
            {installed ? 'Installed' : installing ? 'Installing…' : 'Install'}
          </Button>
          {permissions.length > 0 && (
            <button
              onClick={() => setShowPerms(!showPerms)}
              className={`${textRole.compact} cursor-pointer hover:text-ctp-text ${RISK_TEXT[maxRisk]}`}
              aria-expanded={showPerms}
            >
              {maxRisk !== 'safe' ? `${RISK_WORDS[maxRisk]} · ` : ''}{showPerms ? 'Hide' : 'View'} permissions ({permissions.length})
            </button>
          )}
        </div>
      </div>
      {showPerms && permissions.length > 0 && (
        <div className="mt-2">
          <PermissionRows permissions={permissions} />
        </div>
      )}
      {betaPlugin && (() => {
        const betaRelease = latestRelease(betaPlugin);
        const betaComplete = isComplete(betaRelease);
        const betaCompatible = betaComplete && SUPPORTED_PLUGIN_API_VERSIONS.includes(betaRelease.api);
        const betaPermissions = betaComplete ? betaRelease.permissions : [];
        return (<>
          <div className="mt-1.5 flex items-center gap-3">
            <p className={`flex-1 min-w-0 ${textRole.caption}`}>
              Preview {betaPlugin.latest} is available
              {betaPlugin.marketplaceName ? ` from ${betaPlugin.marketplaceName}` : ''}.
              {!betaComplete && <span className="text-ctp-error"> {INCOMPLETE_LISTING}</span>}
              {betaComplete && !betaCompatible && (
                <span className="text-ctp-error"> Uses plugin API {betaRelease.api}, which this version can&apos;t load.</span>
              )}
              {betaComplete && (betaPermissions.length > 0 ? ' It asks for these permissions:' : ' It asks for no permissions.')}
            </p>
            <Button
              onClick={onInstallBeta}
              disabled={installingBeta || !betaCompatible}
              kind="ghost"
            >
              {installingBeta ? 'Installing…' : 'Install preview'}
            </Button>
          </div>
          {betaPermissions.length > 0 && (
            <div className="mt-1" data-testid={`preview-permissions-${plugin.id}`}>
              <PermissionRows permissions={betaPermissions} notIn={plugin.latest}
                added={complete ? betaPermissions.filter((perm) => !permissions.includes(perm)) : []} />
            </div>
          )}
        </>);
      })()}
    </div>
  );
}

/** Installs of a plugin's latest release: which are running, and why the last one of each failed. */
function useInstalls(accept: typeof acceptPermissions, onInstalled: () => unknown) {
  const [installs, setInstalls] = useState<Record<string, { busy?: boolean; error?: string }>>({});
  const install = async (plugin: MarketplacePluginWithSource) => {
    const release = latestRelease(plugin);
    if (!release) return;
    const show = (state: { busy?: boolean; error?: string }) => setInstalls((prev) => ({ ...prev, [plugin.id]: state }));
    show({ busy: true });
    try {
      const result = await window.clubhouse.marketplace.installPlugin({
        pluginId: plugin.id,
        version: plugin.latest,
        assetUrl: release.asset,
        sha256: release.sha256,
        api: release.api,
        permissions: release.permissions,
      });
      if (result.success) {
        // The card or preview row listed these, so installing it accepts them.
        await accept(plugin.id, release.permissions);
        try {
          await onInstalled();
        } catch (err: unknown) {
          // telemetry-exempt: shown on the plugin's card
          const reason = err instanceof Error ? err.message : String(err);
          show({ error: `Installed, but the list of plugins could not be refreshed: ${reason}. Restart Clubhouse to see the plugin.` });
          return;
        }
      }
      show(result.success ? {} : { error: result.error || 'Install failed' });
    } catch (err: unknown) {
      // telemetry-exempt: the plugin's row shows why its install failed.
      show({ error: err instanceof Error ? err.message : 'Install failed' });
    }
  };
  return { installs, install };
}

export function PluginMarketplaceDialog({ onClose }: { onClose: () => void }) {
  const [host, setHost] = useState('');
  const satellites = useAnnexClientStore(s => s.satellites);
  const selector = <label className="block mb-3">Computer <select aria-label="Marketplace computer" value={host} onChange={event => setHost(event.target.value)}>
    <option value="">This computer</option>
    {satellites.map(s => <option key={s.fingerprint} value={s.fingerprint}>{s.alias}{s.state !== 'connected' ? ' (offline)' : ''}</option>)}
  </select></label>;
  if (host) return <RemotePluginMarketplaceDialog key={host} host={host} hostLabel={satellites.find(s => s.fingerprint === host)?.alias ?? 'Selected computer'} hostSelector={selector} onClose={onClose} />;
  return <LocalPluginMarketplaceDialog onClose={onClose} hostSelector={selector} />;
}
function LocalPluginMarketplaceDialog({ onClose, hostSelector }: { onClose: () => void; hostSelector: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<MarketplaceFetchResult | null>(null);
  const [customMarketplaces, setCustomMarketplaces] = useState<CustomMarketplace[]>([]);
  const [customPlugins, setCustomPlugins] = useState<MarketplacePluginWithSource[]>([]);
  const [customErrors, setCustomErrors] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [activeTab, setActiveTab] = useState<FilterTab>('all');
  const [registryVersionWarning, setRegistryVersionWarning] = useState(false);
  const [betaPlugins, setBetaPlugins] = useState<Map<string, MarketplacePluginWithSource>>(new Map());
  const [showRestartPrompt, setShowRestartPrompt] = useState(false);

  const plugins = usePluginStore((s) => s.plugins);

  // Full re-discovery + activation so plugin list updates immediately.
  // Pass active project context so project-scope plugins activate
  // for the current project (Mission 69).
  const latest = useInstalls(acceptPermissions, () => refreshCommunityPlugins(openProjectForPlugins()));
  // The version in use keeps running until the restart, so its permissions stay accepted.
  const beta = useInstalls(acceptMorePermissions, () => setShowRestartPrompt(true));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Fetch official registry
        const result = await window.clubhouse.marketplace.fetchRegistry();
        if (cancelled) return;
        if (result.registry.version > SUPPORTED_REGISTRY_VERSION) {
          setRegistryVersionWarning(true);
        }
        setData(result);

        // Fetch custom marketplace registries
        try {
          const customs = await window.clubhouse.marketplace.listCustomMarketplaces();
          if (cancelled) return;
          setCustomMarketplaces(customs);

          const officialIds = new Set(result.registry.plugins.map((p: MarketplacePlugin) => p.id));
          const allCustomPlugins: MarketplacePluginWithSource[] = [];
          const errors: Record<string, string> = {};
          const betaMap = new Map<string, MarketplacePluginWithSource>();

          const customResults = await window.clubhouse.marketplace.fetchCustomRegistries();
          for (const entry of customResults) {
            if (entry.error) {
              errors[entry.marketplace.id] = entry.error;
            } else {
              for (const listed of entry.registry.plugins) {
                const plugin = { ...listed, marketplaceId: entry.marketplace.id, marketplaceName: entry.marketplace.name };
                if (officialIds.has(plugin.id)) {
                  // Beta version of an official plugin — annotate the existing card
                  betaMap.set(plugin.id, plugin);
                } else {
                  officialIds.add(plugin.id);
                  allCustomPlugins.push(plugin);
                }
              }
            }
          }

          if (!cancelled) {
            setCustomPlugins(allCustomPlugins);
            setCustomErrors(errors);
            setBetaPlugins(betaMap);
          }
        } catch {
          // telemetry-exempt: custom marketplaces are non-critical
        }
      } catch (err: unknown) {
        // telemetry-exempt: the dialog shows why the registry couldn't be read.
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to fetch registry');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const featuredMap = useMemo(() => new Map<string, MarketplaceFeaturedEntry>(data?.featured?.featured.map((f) => [f.id, f])), [data]);

  // Merge official and custom plugins into a unified list
  const allPlugins: MarketplacePluginWithSource[] = useMemo(
    () => (data ? [...data.registry.plugins, ...customPlugins] : []), [data, customPlugins]);

  const filteredPlugins = useMemo(() => {
    let plugins = allPlugins;

    // Tab filter
    if (activeTab === 'featured') {
      plugins = plugins.filter((p) => featuredMap.has(p.id));
    } else if (activeTab === 'official') {
      plugins = plugins.filter((p) => p.official);
    }

    // Search filter
    if (search.trim()) {
      const q = search.toLowerCase();
      plugins = plugins.filter(
        (p) => [p.name, p.description, p.author, p.marketplaceName, ...tagsOf(p)]
          .some((text) => typeof text === 'string' && text.toLowerCase().includes(q)),
      );
    }

    return plugins;
  }, [allPlugins, activeTab, search, featuredMap]);

  const tabs: { key: FilterTab; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'featured', label: 'Featured' },
    { key: 'official', label: 'Official' },
  ];

  const customErrorEntries = Object.entries(customErrors);

  return (
    <Modal
      open
      onClose={onClose}
      title="Plugin marketplace"
      width="w-full max-w-2xl mx-4"
      backdropTestId="marketplace-overlay"
      footer={
        <>
          <p className={`${settingsHelp} mr-auto`}>
            {data ? `${allPlugins.length} plugin(s) available` : ''}
            {customPlugins.length > 0 ? `, ${customPlugins.length} from other marketplaces` : ''}
          </p>
          <Button onClick={onClose} kind="ghost" data-testid="marketplace-close">
            Close
          </Button>
        </>
      }
    >
      <div className="flex flex-col max-h-[70vh] -mt-1" data-testid="marketplace-dialog">
        {hostSelector}
        {/* Header */}
        <div className="pb-3">
          {registryVersionWarning && (
            <p className={`mb-2 ${textRole.compact} text-ctp-warning`}>
              A newer registry format is available. Update Clubhouse for the best experience.
            </p>
          )}

          {customErrorEntries.length > 0 && (
            <div className={`mb-2 ${textRole.error}`}>
              {customErrorEntries.map(([id, err]) => {
                const mkt = customMarketplaces.find((m) => m.id === id);
                return (
                  <p key={id}>Couldn&apos;t load &ldquo;{mkt?.name || id}&rdquo;. {err}</p>
                );
              })}
            </div>
          )}

          {showRestartPrompt && (
            <div className="mb-2 flex items-center gap-3">
              <p className={`flex-1 min-w-0 ${textRole.control}`}>Preview installed. Restart Clubhouse to load the new version.</p>
              <Button
                onClick={() => window.clubhouse.app.restart()}
                kind="primary"
              >
                Restart now
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search plugins…"
              aria-label="Search plugins"
              className={`${settingsInput} flex-auto basis-40 min-w-0`}
              data-testid="marketplace-search"
            />
            <div role="tablist" aria-label="Filter plugins" onKeyDown={moveTab} className="flex flex-wrap max-w-full min-h-7 p-0.5 gap-0.5 rounded-md border border-surface-1">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.key}
                  tabIndex={activeTab === tab.key ? 0 : -1}
                  onClick={() => setActiveTab(tab.key)}
                  className={`min-h-[22px] px-2 rounded ${textRole.compact} cursor-pointer transition-colors focus-ring ${
                    activeTab === tab.key ? 'bg-surface-1 text-ctp-text' : 'text-ctp-overlay1 hover:text-ctp-text'
                  }`}
                  data-testid={`marketplace-tab-${tab.key}`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Content */}
        <div className="flex-1 min-h-0 overflow-y-auto">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-12">
              <Spinner />
              <p className={settingsHelp}>Loading marketplace...</p>
            </div>
          )}

          {error && (
            <div className="py-12 text-center">
              <p className={`${textRole.error} mb-1`}>Failed to load marketplace</p>
              <p className={settingsHelp}>{error}</p>
            </div>
          )}

          {!loading && !error && filteredPlugins.length === 0 && (
            <p className={`${settingsHelp} py-12 text-center`}>
              {search ? 'No plugins match your search.' : 'No plugins available.'}
            </p>
          )}

          {!loading && !error && filteredPlugins.length > 0 && (
            <div data-testid="marketplace-list">
              {filteredPlugins.map((plugin) => (
                <div key={plugin.id}>
                  <PluginCard
                    plugin={plugin}
                    featured={featuredMap.get(plugin.id)}
                    installed={!!plugins[plugin.id]}
                    installing={!!latest.installs[plugin.id]?.busy}
                    onInstall={() => void latest.install(plugin)}
                    betaPlugin={betaPlugins.get(plugin.id)}
                    installingBeta={!!beta.installs[plugin.id]?.busy}
                    onInstallBeta={() => {
                      const preview = betaPlugins.get(plugin.id);
                      if (preview) void beta.install(preview);
                    }}
                  />
                  {[latest, beta].map(({ installs }, i) => installs[plugin.id]?.error && (
                    <p key={i} className={`${textRole.error} -mt-1 mb-2`}>{installs[plugin.id].error}</p>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
