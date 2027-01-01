import { useState, useEffect, useCallback } from 'react';
import { usePluginStore } from '../../plugins/plugin-store';
import { saveAppEnabled, writeSystemValue } from '../../plugins/system-storage';
import { useUIStore } from '../../stores/uiStore';
import { useBadgeStore } from '../../stores/badgeStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePluginUpdateStore } from '../../stores/pluginUpdateStore';
import { activatePlugin, answerByTurningOn, deactivatePlugin, refreshCommunityPlugins, startPlugin, stopPlugin } from '../../plugins/plugin-loader';
import { forgetPlugin } from '../../plugins/accepted-permissions';
import { CANVAS_SUB_PLUGIN_IDS } from '../../plugins/builtin';
import type { ProjectPluginInjections } from '../../../shared/types';
import type { PluginRegistryEntry } from '../../../shared/plugin-types';
import type { CustomMarketplace } from '../../../shared/marketplace-types';
import { PluginMarketplaceDialog } from './PluginMarketplaceDialog';
import { PluginStatusLines } from './PluginStatusLines';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { openProjectForPlugins } from '../../plugins/open-project';
import { textRole } from '../../components/typography';
import { Toggle } from '../../components/Toggle';
import { SettingsPage, SettingsSection, SettingsField, SettingsBlock, SettingsToggleField, settingsInput, settingsHelp } from './SettingsLayout';
import { useLeftoverCleanup } from './useLeftoverCleanup';
import { useBusy } from '../../hooks/useSaving';
import { Button } from '../../components/Button';
import { tel } from '../../telemetry';

/** Plain source word shown in a plugin's meta line. */
export function pluginSourceLabel(entry: PluginRegistryEntry): string | null {
  if (entry.source === 'builtin') return 'Built-in';
  if (entry.source === 'marketplace') return 'Official';
  if (entry.source === 'community') return 'Community';
  return null;
}

/** "Built-in · 1.0.0" */
export function pluginMetaText(entry: PluginRegistryEntry): string {
  const source = pluginSourceLabel(entry);
  return [source, entry.manifest.version].filter(Boolean).join(' · ');
}

/** Saves one of the app's own plugin settings, best effort: the change already applies in this window. */
async function saveSystemValue(key: string, value: unknown): Promise<void> {
  try {
    await writeSystemValue(key, value);
  } catch { /* telemetry-exempt: the choice isn't remembered, and works until restart */ }
}

/** Saves which plugins are on for the whole app, best effort as above. */
async function rememberAppEnabled(): Promise<void> {
  try {
    await saveAppEnabled();
  } catch { /* telemetry-exempt: the choice isn't remembered, and works until restart */ }
}

/** Turns a plugin off, cleans up what it added to every known project, and deletes it from disk. */
async function uninstallPlugin(pluginId: string): Promise<void> {
  usePluginStore.getState().disableApp(pluginId);
  // Saved first, without the stop waiting for it.
  await Promise.all([rememberAppEnabled(), stopPlugin(pluginId)]);
  for (const project of useProjectStore.getState().projects) {
    if (!project.path) continue;
    try {
      await window.clubhouse.plugin.cleanupProjectInjections(pluginId, project.path);
    } catch { /* telemetry-exempt: best effort; the plugin is removed either way */ }
  }
  // First, so a plugin that couldn't be deleted asks again.
  await forgetPlugin(pluginId);
  await window.clubhouse.plugin.uninstall(pluginId);
  usePluginStore.getState().removePlugin(pluginId);
}

/** Asks `question`, then uninstalls the plugins. */
async function uninstallAfter(question: string, entries: PluginRegistryEntry[]): Promise<void> {
  if (!await showConfirmDialog(question).promise) return;
  for (const entry of entries) await uninstallPlugin(entry.manifest.id);
}

/**
 * Enable/disable logic shared by the plugin list and the plugin detail page.
 * Scope follows the settings context: app-wide in app settings, per project
 * in a project's settings.
 */
export function usePluginEnableToggle() {
  const projectEnabled = usePluginStore((s) => s.projectEnabled);
  const appEnabled = usePluginStore((s) => s.appEnabled);
  const enableForProject = usePluginStore((s) => s.enableForProject);
  const disableForProject = usePluginStore((s) => s.disableForProject);
  const enableApp = usePluginStore((s) => s.enableApp);
  const disableApp = usePluginStore((s) => s.disableApp);
  const settingsContext = useUIStore((s) => s.settingsContext);
  const projects = useProjectStore((s) => s.projects);

  const isAppContext = settingsContext === 'app';
  const projectId = isAppContext ? undefined : settingsContext;
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;

  const isEnabled = (pluginId: string): boolean => {
    if (isAppContext) {
      return appEnabled.includes(pluginId);
    }
    return projectId ? (projectEnabled[projectId] || []).includes(pluginId) : false;
  };

  /** Saves the project's list as it is now: it may have changed while a plugin started. */
  const saveProjectEnabled = () =>
    saveSystemValue(`project-enabled-${projectId}`, usePluginStore.getState().projectEnabled[projectId!] ?? []);

  const toggle = async (pluginId: string) => {
    const enabled = isEnabled(pluginId);
    if (enabled) {
      // When disabling canvas, also disable its sub-plugins
      const idsToDisable = pluginId === 'canvas'
        ? [pluginId, ...Array.from(CANVAS_SUB_PLUGIN_IDS).filter((id) => isEnabled(id))]
        : [pluginId];
      // Off first, so a start that is still under way sees it. Then saved, without the stop waiting for it.
      if (isAppContext) {
        for (const id of idsToDisable) disableApp(id);
        await Promise.all([rememberAppEnabled(), ...idsToDisable.map((id) => stopPlugin(id))]);
      } else if (projectId) {
        for (const id of idsToDisable) disableForProject(projectId, id);
        const stopping = idsToDisable.map((id) => deactivatePlugin(id, projectId));
        // Now, as its contexts have ended: once they are done stopping, a new start's badges would go too.
        for (const id of idsToDisable) useBadgeStore.getState().clearPluginBadges(id, projectId);
        await Promise.all([saveProjectEnabled(), ...stopping]);
      }
    } else {
      if (isAppContext) {
        // Turning canvas on also turns on its sub-plugins (symmetric with
        // cascade-disable on canvas off)
        const idsToEnable = pluginId === 'canvas'
          ? [pluginId, ...Array.from(CANVAS_SUB_PLUGIN_IDS).filter((id) => !isEnabled(id))]
          : [pluginId];
        for (const id of idsToEnable) {
          const entry = usePluginStore.getState().plugins[id];
          if (entry?.status === 'disabled' || (entry?.status === 'errored' && id === pluginId)) {
            usePluginStore.getState().setPluginStatus(id, 'registered');
          }
          await answerByTurningOn(id);
          enableApp(id);
          await startPlugin(id, openProjectForPlugins());
        }
      } else if (projectId) {
        const entry = usePluginStore.getState().plugins[pluginId];
        if (entry?.status === 'errored') {
          usePluginStore.getState().setPluginStatus(pluginId, 'registered');
        }
        await answerByTurningOn(pluginId);
        enableForProject(projectId, pluginId);
        const projectPath = project?.path;
        await activatePlugin(pluginId, projectId, projectPath);
      }
      // Saves the current state, with any cascade-enabled sub-plugins
      if (isAppContext) await rememberAppEnabled();
      else await saveProjectEnabled();
    }
  };

  return { isEnabled, toggle };
}

function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 5l14 14M19 5 5 19" />
    </svg>
  );
}

function hasAnyInjections(inj: ProjectPluginInjections): boolean {
  return (
    inj.skills.length > 0 ||
    inj.agentTemplates.length > 0 ||
    inj.hasInstructions ||
    inj.permissionAllowCount > 0 ||
    inj.permissionDenyCount > 0 ||
    inj.mcpServerNames.length > 0
  );
}

/**
 * Shown in project context when uninstalled plugins left injections behind.
 * Provides a one-click cleanup for each orphaned plugin.
 */
function OrphanInjectionsBanner({
  projectPath,
  knownPluginIds,
}: {
  projectPath: string;
  knownPluginIds: string[];
}) {
  const [orphans, setOrphans] = useState<string[] | null>(null);

  const knownPluginIdsSerialized = JSON.stringify(knownPluginIds.slice().sort());
  const load = useCallback(async () => {
    try {
      const ids = await window.clubhouse.plugin.listOrphanedPluginIds(projectPath, knownPluginIds);
      setOrphans(ids);
    } catch (err) {
      tel.exception(err, { handled: true });
      setOrphans([]);
    }
  }, [projectPath, knownPluginIdsSerialized]);
  const { cleaning, clean, cleanAll } = useLeftoverCleanup(projectPath, load);

  useEffect(() => {
    load();
  }, [load]);

  if (!orphans || orphans.length === 0) return null;

  return (
    <SettingsSection
      title="Left behind by removed plugins"
      meta={String(orphans.length)}
      actions={orphans.length > 1 ? (
        <Button
          onClick={() => cleanAll(orphans)}
          disabled={cleaning !== null}
          kind="ghost"
          data-testid="clean-all-orphans-btn"
        >
          {cleaning ? 'Cleaning…' : 'Clean all'}
        </Button>
      ) : undefined}
    >
      <div data-testid="orphan-injections-banner">
        <p className={`${textRole.compact} text-ctp-warning mb-1.5`}>
          These uninstalled plugins left skills, instructions, permissions or MCP servers in this project.
        </p>
        {orphans.map((id) => (
          <div key={id} className="flex items-center gap-3 h-9 border-t border-surface-0">
            <span className={`flex-1 min-w-0 truncate ${textRole.control} font-mono`}>{id}</span>
            <Button
              onClick={() => clean(id)}
              disabled={cleaning !== null}
              kind="ghost"
              data-testid={`clean-orphan-btn-${id}`}
            >
              {cleaning === id ? 'Cleaning…' : 'Clean up'}
            </Button>
          </div>
        ))}
      </div>
    </SettingsSection>
  );
}

function PluginInjectionsPanel({
  pluginId,
  projectPath,
}: {
  pluginId: string;
  projectPath: string;
}) {
  const [injections, setInjections] = useState<ProjectPluginInjections | null>(null);
  const { busy: cleaning, error: cleanError, run } = useBusy();

  const load = useCallback(async () => {
    try {
      const data = await window.clubhouse.plugin.listProjectInjections(pluginId, projectPath);
      setInjections(data);
    } catch (err) {
      tel.exception(err, { handled: true });
      setInjections(null);
    }
  }, [pluginId, projectPath]);

  useEffect(() => {
    load();
  }, [load]);

  if (!injections || !hasAnyInjections(injections)) return null;

  const handleClean = () => run(async () => {
    await window.clubhouse.plugin.cleanupProjectInjections(pluginId, projectPath);
    await load();
  }, (err) => (err instanceof Error ? err.message : 'Cleanup failed'));

  const parts: string[] = [
    ...injections.skills.map((s) => `skill ${s}`),
    ...injections.agentTemplates.map((t) => `agent template ${t}`),
    ...(injections.hasInstructions ? ['agent instructions'] : []),
    ...(injections.permissionAllowCount > 0
      ? [`${injections.permissionAllowCount} allow rule${injections.permissionAllowCount !== 1 ? 's' : ''}`]
      : []),
    ...(injections.permissionDenyCount > 0
      ? [`${injections.permissionDenyCount} deny rule${injections.permissionDenyCount !== 1 ? 's' : ''}`]
      : []),
    ...injections.mcpServerNames.map((m) => `MCP server ${m}`),
  ];

  return (
    <div className="mt-1 flex items-center gap-3" data-testid={`injections-panel-${pluginId}`}>
      <p className={`flex-1 min-w-0 ${textRole.help}`}>
        Added {parts.join(', ')} to this project.
        {cleanError && <span className="text-ctp-error"> {cleanError}</span>}
      </p>
      <Button
        onClick={handleClean}
        disabled={cleaning}
        kind="quiet"
        data-testid={`clean-injections-btn-${pluginId}`}
      >
        {cleaning ? 'Removing…' : 'Remove all'}
      </Button>
    </div>
  );
}

function PluginRow({
  entry,
  enabled,
  onToggle,
  onOpenSettings,
  onUninstall,
  projectPath,
}: {
  entry: PluginRegistryEntry;
  enabled: boolean;
  onToggle: () => void;
  onOpenSettings: () => void;
  onUninstall?: () => void;
  /** When set, shows what this plugin added to the project */
  projectPath?: string;
}) {
  const id = entry.manifest.id;
  const name = entry.manifest.name;
  const isIncompatible = entry.status === 'incompatible';

  return (
    <div className="py-2 border-t border-surface-0" data-testid={`plugin-row-${id}`}>
      <div className="flex items-center gap-4 min-h-9">
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2 min-w-0">
            <span className={`${textRole.label} truncate`}>{name}</span>
            <span className={`${textRole.help} whitespace-nowrap`} data-testid={`plugin-meta-${id}`}>
              {pluginMetaText(entry)}
            </span>
          </div>
          {entry.manifest.description && (
            <p className={`${textRole.help} mt-px truncate`}>{entry.manifest.description}</p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            onClick={onOpenSettings}
            kind="quiet"
            icon={<GearIcon />}
            iconSize={16}
            title="Plugin settings"
            aria-label={`${name} settings`}
            data-testid={`plugin-settings-btn-${id}`}
          />
          {onUninstall && (
            <Button
              onClick={onUninstall}
              kind="quiet"
              icon={<TrashIcon />}
              iconSize={16}
              title="Uninstall plugin"
              aria-label={`Uninstall ${name}`}
            />
          )}
          <Toggle
            checked={enabled}
            onChange={onToggle}
            disabled={isIncompatible}
            aria-label={name}
          />
        </div>
      </div>

      {/* One plain line per thing that needs action. Nothing when all is well. */}
      <PluginStatusLines entry={entry} />
      {projectPath && (
        <PluginInjectionsPanel pluginId={id} projectPath={projectPath} />
      )}
    </div>
  );
}

function CustomMarketplaceManager() {
  const [marketplaces, setMarketplaces] = useState<CustomMarketplace[]>([]);
  const [loading, setLoading] = useState(true);
  const [addName, setAddName] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const { busy: adding, error: addError, run } = useBusy();

  const loadMarketplaces = async () => {
    try {
      const list = await window.clubhouse.marketplace.listCustomMarketplaces();
      setMarketplaces(list);
    } catch (err) {
      // The list stays as it was.
      tel.exception(err, { handled: true });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMarketplaces();
  }, []);

  const handleAdd = async () => {
    if (!addName.trim() || !addUrl.trim()) return;
    await run(async () => {
      await window.clubhouse.marketplace.addCustomMarketplace({
        name: addName.trim(),
        url: addUrl.trim(),
      });
      setAddName('');
      setAddUrl('');
      await loadMarketplaces();
    }, (err) => (err instanceof Error ? err.message : 'Failed to add marketplace'));
  };

  const handleRemove = async (id: string) => {
    const m = marketplaces.find((x) => x.id === id);
    if (!m) return;
    if (!await showConfirmDialog(`Remove custom marketplace "${m.name}"?`).promise) return;
    try {
      await window.clubhouse.marketplace.removeCustomMarketplace({ id });
      await loadMarketplaces();
    } catch (err) {
      // The list stays as it was.
      tel.exception(err, { handled: true });
    }
  };

  const handleToggle = async (id: string, enabled: boolean) => {
    try {
      await window.clubhouse.marketplace.toggleCustomMarketplace({ id, enabled });
      await loadMarketplaces();
    } catch (err) {
      // The list stays as it was.
      tel.exception(err, { handled: true });
    }
  };

  if (loading) return null;

  return (
    <SettingsSection title="Other marketplaces" meta={String(marketplaces.length)}>
      <div data-testid="custom-marketplace-section">
        <p className={`${settingsHelp} mb-2`}>
          Private or third-party plugin sources, besides the Clubhouse Workshop.
          Each one is a link to a <code className="font-mono text-ctp-subtext1">registry.json</code> file in the Workshop format.
        </p>
        {marketplaces.map((m) => (
          <div
            key={m.id}
            className="flex items-center gap-4 min-h-[46px] py-2 border-t border-surface-0"
            data-testid={`custom-marketplace-${m.id}`}
          >
            <div className="flex-1 min-w-0">
              <div className="flex items-baseline gap-2">
                <span className={textRole.label}>{m.name}</span>
                {!m.enabled && <span className={textRole.help}>Off</span>}
              </div>
              <p className={`${textRole.help} truncate mt-px`} title={m.url}>{m.url}</p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                onClick={() => handleRemove(m.id)}
                kind="quiet"
                icon={<CloseIcon />}
                iconSize={16}
                title="Remove marketplace"
                aria-label={`Remove ${m.name}`}
              />
              <Toggle
                checked={m.enabled}
                onChange={(v) => handleToggle(m.id, v)}
                aria-label={`Use ${m.name}`}
              />
            </div>
          </div>
        ))}
        <SettingsBlock>
          <div className="flex gap-2">
            <input
              type="text"
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              placeholder="Name"
              aria-label="Marketplace name"
              className={`${settingsInput} flex-1 min-w-0`}
              data-testid="custom-marketplace-name"
            />
            <input
              type="text"
              value={addUrl}
              onChange={(e) => setAddUrl(e.target.value)}
              placeholder="Link, e.g. https://…/registry.json"
              aria-label="Marketplace link"
              className={`${settingsInput} flex-[2] min-w-0`}
              data-testid="custom-marketplace-url"
              onKeyDown={(e) => { if (e.key === 'Enter') handleAdd(); }}
            />
            <Button
              onClick={handleAdd}
              disabled={adding || !addName.trim() || !addUrl.trim()}
              kind="ghost"
              data-testid="custom-marketplace-add"
            >
              {adding ? 'Adding…' : 'Add marketplace'}
            </Button>
          </div>
          {addError && <p className={`${textRole.error} mt-1.5`}>{addError}</p>}
        </SettingsBlock>
      </div>
    </SettingsSection>
  );
}

export function PluginListSettings() {
  const plugins = usePluginStore((s) => s.plugins);
  const appEnabled = usePluginStore((s) => s.appEnabled);
  const externalPluginsEnabled = usePluginStore((s) => s.externalPluginsEnabled);
  const showBetaPlugins = usePluginStore((s) => s.showBetaPlugins);
  const setShowBetaPlugins = usePluginStore((s) => s.setShowBetaPlugins);
  const setExternalPluginsEnabled = usePluginStore((s) => s.setExternalPluginsEnabled);
  const openPluginSettings = useUIStore((s) => s.openPluginSettings);
  const settingsContext = useUIStore((s) => s.settingsContext);
  const projects = useProjectStore((s) => s.projects);
  const { isEnabled, toggle: handleToggle } = usePluginEnableToggle();

  // Plugin update state
  const updates = usePluginUpdateStore((s) => s.updates);
  const updating = usePluginUpdateStore((s) => s.updating);
  const checking = usePluginUpdateStore((s) => s.checking);
  const lastCheck = usePluginUpdateStore((s) => s.lastCheck);
  const checkForUpdates = usePluginUpdateStore((s) => s.checkForUpdates);
  const updateAll = usePluginUpdateStore((s) => s.updateAll);

  const [restartHint, setRestartHint] = useState(false);
  const [marketplaceOpen, setMarketplaceOpen] = useState(false);
  const [storesOpen, setStoresOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<string | null>(null);

  // Auto-refresh community plugins on mount so the list is always current.
  // Pass active project context so project-scoped plugins re-activate
  // for the current project (Mission 69). Mount-only effect — capturing
  // initial activeProjectId is intentional.
  useEffect(() => {
    if (externalPluginsEnabled) {
      refreshCommunityPlugins(openProjectForPlugins()).catch(() => {});
    }
  }, []);

  const isAppContext = settingsContext === 'app';
  const projectId = isAppContext ? undefined : settingsContext;
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;

  const allPlugins = Object.values(plugins);
  const filteredPlugins = allPlugins.filter((entry) => {
    if (isAppContext) {
      return true;
    }
    const scopeMatch = entry.manifest.scope === 'project' || entry.manifest.scope === 'dual';
    return scopeMatch && appEnabled.includes(entry.manifest.id);
  });

  // Split into builtin and external sections (local computation, safe from Zustand gotcha)
  // Hide canvas sub-plugins (group-project, sticky-note) unless canvas is enabled.
  // Plugins that require MCP always show: the Clubhouse MCP always runs.
  const canvasEnabled = appEnabled.includes('canvas');
  const builtinPlugins = filteredPlugins.filter((e) => {
    if (e.source !== 'builtin') return false;
    if (CANVAS_SUB_PLUGIN_IDS.has(e.manifest.id) && !canvasEnabled) return false;
    return true;
  });
  const externalPlugins = filteredPlugins.filter((e) => e.source === 'community' || e.source === 'marketplace');

  const handleExternalToggle = async () => {
    const newValue = !externalPluginsEnabled;
    setExternalPluginsEnabled(newValue);
    setRestartHint(true);
    await saveSystemValue('external-plugins-enabled', newValue);
    // Mission 69: When enabling the external master flag, immediately
    // discover and re-activate any previously-enabled external plugins
    // (including project-scope ones for the current project). Without
    // this, users had to manually click "Reload Local Plugins" and then
    // navigate away/back to a project to see their plugins return.
    if (newValue) {
      try {
        await refreshCommunityPlugins(openProjectForPlugins());
      } catch { /* telemetry-exempt: best-effort re-discovery after the flag is saved; plugins reappear on the next reload */ }
    }
  };

  const handleBetaPluginsToggle = async () => {
    const newValue = !showBetaPlugins;
    setShowBetaPlugins(newValue);
    try {
      await window.clubhouse.marketplace.saveMarketplaceSettings({ showBetaPlugins: newValue });
    } catch (err) { tel.exception(err, { handled: true }); }
  };

  const handleUninstall = async (pluginId: string) => {
    const entry = usePluginStore.getState().plugins[pluginId];
    if (!entry || entry.source === 'builtin') return;
    await uninstallAfter(`Uninstall "${entry.manifest.name}"? This will delete the plugin and clean up all its project injections.`, [entry]);
  };

  const handleUninstallAll = async () => {
    if (externalPlugins.length === 0) return;
    await uninstallAfter(`Uninstall all ${externalPlugins.length} external plugin(s)? This will delete them from disk and clean up their project injections.`, externalPlugins);
  };

  const handleScanNewPlugins = async () => {
    setScanning(true);
    setScanResult(null);
    try {
      const result = await refreshCommunityPlugins({ ...openProjectForPlugins(), reloadActive: true });
      const parts: string[] = [];
      if (result.discovered.length > 0) {
        parts.push(`${result.discovered.length} new plugin(s) found`);
      }
      if (result.activated.length > 0) {
        parts.push(`${result.activated.length} plugin(s) activated`);
      }
      if (result.incompatible.length > 0) {
        parts.push(`${result.incompatible.length} plugin(s) incompatible with this version`);
      }
      if (result.failed?.length) {
        parts.push(`${result.failed.length} plugin${result.failed.length === 1 ? '' : 's'} couldn’t reload`);
      }
      // A plugin waiting for approval isn't up to date: count it on its own.
      const current = usePluginStore.getState().plugins;
      const waiting = result.refreshed.filter((id) => current[id]?.status === 'pending-approval').length;
      if (waiting > 0) {
        parts.push(`${waiting} plugin${waiting === 1 ? '' : 's'} waiting for approval`);
      }
      if (parts.length === 0) {
        const refreshCount = result.refreshed.length;
        setScanResult(refreshCount > 0 ? `${refreshCount} plugin(s) up to date.` : 'No plugins found.');
      } else {
        setScanResult(parts.join(', ') + '.');
      }
    } catch (err) {
      tel.exception(err, { handled: true });
      setScanResult('Failed to scan for plugins.');
    } finally {
      setScanning(false);
    }
  };


  const renderPluginList = (entries: PluginRegistryEntry[], showUninstall: boolean) => (
    <div>
      {entries.map((entry) => (
        <PluginRow
          key={entry.manifest.id}
          entry={entry}
          enabled={isEnabled(entry.manifest.id)}
          onToggle={() => handleToggle(entry.manifest.id)}
          onOpenSettings={() => openPluginSettings(entry.manifest.id)}
          onUninstall={showUninstall ? () => handleUninstall(entry.manifest.id) : undefined}
          projectPath={!isAppContext && project?.path ? project.path : undefined}
        />
      ))}
    </div>
  );

  const projectName = project?.displayName || project?.name || 'this project';

  const description = isAppContext ? (
    <>
      Turn plugins on for the app. Project plugins also need turning on in each project.
      Find and share plugins in the{' '}
      <a
        href="https://github.com/Agent-Clubhouse/Clubhouse-Workshop"
        target="_blank"
        rel="noopener noreferrer"
        className="text-ctp-accent hover:underline"
        data-testid="workshop-link"
      >
        Clubhouse Workshop
      </a>.
    </>
  ) : (
    `Turn plugins on for ${projectName}. Only plugins turned on for the app appear here. Install and remove plugins in app settings.`
  );

  const headerActions = isAppContext ? (
    <>
      <Button
        onClick={() => setStoresOpen((v) => !v)}
        kind="ghost"
        aria-expanded={storesOpen}
        data-testid="custom-marketplace-toggle"
      >
        Other marketplaces…
      </Button>
      <Button
        onClick={() => setMarketplaceOpen(true)}
        kind="primary"
        data-testid="marketplace-button"
      >
        Browse marketplace
      </Button>
    </>
  ) : undefined;

  return (
    <SettingsPage title="Plugins" description={description} actions={headerActions}>
      {/* Custom plugin stores (app context only), opened from the header */}
      {isAppContext && storesOpen && <CustomMarketplaceManager />}

      {/* Orphaned injections (project context only) */}
      {!isAppContext && project?.path && (
        <OrphanInjectionsBanner
          projectPath={project.path}
          knownPluginIds={Object.keys(plugins)}
        />
      )}

      {builtinPlugins.length > 0 && (
        <SettingsSection title="Built-in" meta={String(builtinPlugins.length)}>
          {renderPluginList(builtinPlugins, false)}
        </SettingsSection>
      )}

      {isAppContext && (
        <>
          <SettingsSection title="From the marketplace" meta={String(externalPlugins.length)}>
            <SettingsField
              label="Allow external plugins"
              help={restartHint
                ? <span className="text-ctp-warning">Restart Clubhouse for this change to take full effect.</span>
                : 'Plugins from the Clubhouse Workshop and other marketplaces. They run with your access, so add only ones you trust.'}
            >
              <span data-testid="external-plugins-toggle" className="inline-flex">
                <Toggle
                  checked={externalPluginsEnabled}
                  onChange={handleExternalToggle}
                  aria-label="Allow external plugins"
                />
              </span>
            </SettingsField>
            {externalPlugins.length > 0 ? (
              renderPluginList(externalPlugins, true)
            ) : (
              <SettingsBlock>
                <p className={settingsHelp}>
                  {externalPluginsEnabled
                    ? 'No external plugins installed. Browse the marketplace, or put plugins in ~/.clubhouse/plugins/ and restart.'
                    : 'Allow external plugins to find and load plugins from the marketplace.'}
                </p>
              </SettingsBlock>
            )}
          </SettingsSection>

          <SettingsSection title="Updates and local plugins">
            <SettingsField
              label="Plugin updates"
              help={lastCheck
                ? <span data-testid="last-check-time">Last checked {new Date(lastCheck).toLocaleString()}.</span>
                : 'Check the Clubhouse Workshop and your other marketplaces for newer versions.'}
            >
              {updates.length > 1 && (
                <Button
                  onClick={updateAll}
                  disabled={Object.keys(updating).length > 0}
                  kind="ghost"
                  data-testid="update-all-button"
                >
                  Update all ({updates.length})
                </Button>
              )}
              <Button
                onClick={checkForUpdates}
                disabled={checking}
                kind="ghost"
                data-testid="check-updates-button"
              >
                {checking ? 'Checking…' : 'Check for updates'}
              </Button>
            </SettingsField>
            <SettingsToggleField label="Preview versions" help="Offer preview versions from the Clubhouse Workshop."
              checked={showBetaPlugins}
              onChange={handleBetaPluginsToggle}
              aria-label="Preview versions of plugins"
            />
            <SettingsField
              label="Local plugins"
              help={scanResult ?? <>Load plugins you put in <code className="font-mono">~/.clubhouse/plugins/</code>.</>}
            >
              <Button
                onClick={handleScanNewPlugins}
                disabled={scanning}
                kind="ghost"
                data-testid="scan-plugins-button"
              >
                {scanning ? 'Reloading…' : 'Reload'}
              </Button>
            </SettingsField>
            {externalPlugins.length > 0 && (
              <SettingsField
                label="Uninstall all external plugins"
                help="Deletes them from disk and removes what they added to projects."
              >
                <Button onClick={handleUninstallAll} kind="danger">
                  Uninstall all…
                </Button>
              </SettingsField>
            )}
          </SettingsSection>

        </>
      )}

      {/* External plugins in project context (no master switch, no uninstall) */}
      {!isAppContext && externalPlugins.length > 0 && (
        <SettingsSection title="From the marketplace" meta={String(externalPlugins.length)}>
          {renderPluginList(externalPlugins, false)}
        </SettingsSection>
      )}

      {/* Empty state when no plugins at all */}
      {filteredPlugins.length === 0 && (
        <p className={`${settingsHelp} mt-4`}>
          No {isAppContext ? '' : 'project '}plugins installed.
          Put plugins in <code className="font-mono">~/.clubhouse/plugins/</code> and restart.
        </p>
      )}

      {marketplaceOpen && (
        <PluginMarketplaceDialog onClose={() => setMarketplaceOpen(false)} />
      )}
    </SettingsPage>
  );
}
