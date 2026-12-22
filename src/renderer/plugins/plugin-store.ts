import { create } from 'zustand';
import type {
  PluginRegistryEntry,
  PluginModule,
  PluginStatus,
  PluginManifest,
  PluginSource,
  PluginPermission,
} from '../../shared/plugin-types';
import { RESERVED_BUILTIN_PLUGIN_IDS } from '../../shared/manifest-validator';

export const MAX_PERMISSION_VIOLATIONS = 100;

export interface PermissionViolation {
  pluginId: string;
  pluginName: string;
  permission: PluginPermission;
  apiName: string;
  timestamp: number;
}

/**
 * Why an external plugin at `pluginPath` can't register as `pluginId`, or null
 * when it can. An id belongs to the built-in plugin that uses it, or to the
 * folder that registered it first until that plugin is removed. The same
 * folder can register again, which is how refreshes and updates work.
 */
export function pluginIdConflict(
  plugins: Record<string, PluginRegistryEntry>,
  pluginId: string,
  pluginPath: string,
): string | null {
  const existing = plugins[pluginId];
  if (RESERVED_BUILTIN_PLUGIN_IDS.includes(pluginId) || existing?.source === 'builtin') {
    return `Plugin id "${pluginId}" belongs to a built-in plugin`;
  }
  if (existing && existing.pluginPath !== pluginPath) {
    return `Plugin id "${pluginId}" is already registered from ${existing.pluginPath}`;
  }
  return null;
}

interface PluginState {
  plugins: Record<string, PluginRegistryEntry>;
  projectEnabled: Record<string, string[]>;   // projectId -> pluginIds
  appEnabled: string[];
  modules: Record<string, PluginModule>;
  safeModeActive: boolean;
  pluginSettings: Record<string, Record<string, unknown>>; // "projectId:pluginId" or "app:pluginId" -> settings
  externalPluginsEnabled: boolean;
  showBetaPlugins: boolean;
  permissionViolations: PermissionViolation[];
  contextRevision: number;
  /** Dynamic plugin titles set via the window API (pluginId -> title). */
  pluginTitles: Record<string, string>;

  // Actions
  bumpContextRevision: () => void;
  setExternalPluginsEnabled: (enabled: boolean) => void;
  setShowBetaPlugins: (enabled: boolean) => void;
  /** Returns false, changing nothing, when another plugin already owns the id (see pluginIdConflict). */
  registerPlugin: (manifest: PluginManifest, source: PluginSource, pluginPath: string, status?: PluginStatus, error?: string) => boolean;
  setPluginStatus: (pluginId: string, status: PluginStatus, error?: string) => void;
  setPluginModule: (pluginId: string, mod: PluginModule) => void;
  removePluginModule: (pluginId: string) => void;
  enableForProject: (projectId: string, pluginId: string) => void;
  disableForProject: (projectId: string, pluginId: string) => void;
  loadProjectPluginConfig: (projectId: string, enabledIds: string[]) => void;
  enableApp: (pluginId: string) => void;
  disableApp: (pluginId: string) => void;
  loadAppPluginConfig: (enabledIds: string[]) => void;
  setPluginSetting: (scope: string, pluginId: string, key: string, value: unknown) => void;
  loadPluginSettings: (settingsKey: string, settings: Record<string, unknown>) => void;
  setSafeModeActive: (active: boolean) => void;
  removePlugin: (pluginId: string) => void;
  /** Drop a plugin's registration but keep where it is enabled, so its id can register from another folder. */
  releasePlugin: (pluginId: string) => void;
  recordPermissionViolation: (violation: PermissionViolation) => void;
  clearPermissionViolation: (pluginId: string) => void;
  setPendingPermissions: (pluginId: string, permissions: PluginPermission[] | undefined) => void;
  setPluginTitle: (pluginId: string, title: string) => void;
  clearPluginTitle: (pluginId: string) => void;
}

export const usePluginStore = create<PluginState>((set, get) => ({
  plugins: {},
  projectEnabled: {},
  appEnabled: [],
  modules: {},
  safeModeActive: false,
  pluginSettings: {},
  externalPluginsEnabled: false,
  showBetaPlugins: false,
  permissionViolations: [],
  contextRevision: 0,
  pluginTitles: {},

  bumpContextRevision: () =>
    set((s) => ({ contextRevision: s.contextRevision + 1 })),

  setExternalPluginsEnabled: (enabled) =>
    set({ externalPluginsEnabled: enabled }),

  setShowBetaPlugins: (enabled) =>
    set({ showBetaPlugins: enabled }),

  registerPlugin: (manifest, source, pluginPath, status = 'registered', error) => {
    if (source !== 'builtin' && pluginIdConflict(get().plugins, manifest.id, pluginPath)) return false;
    set((s) => ({
      plugins: {
        ...s.plugins,
        [manifest.id]: { manifest, status, error, source, pluginPath },
      },
    }));
    return true;
  },

  setPluginStatus: (pluginId, status, error) =>
    set((s) => {
      const entry = s.plugins[pluginId];
      if (!entry) return s;
      return {
        plugins: {
          ...s.plugins,
          [pluginId]: { ...entry, status, error: error !== undefined ? error : undefined },
        },
      };
    }),

  setPluginModule: (pluginId, mod) =>
    set((s) => ({
      modules: { ...s.modules, [pluginId]: mod },
    })),

  removePluginModule: (pluginId) =>
    set((s) => {
      const { [pluginId]: _, ...rest } = s.modules;
      return { modules: rest };
    }),

  enableForProject: (projectId, pluginId) =>
    set((s) => {
      const current = s.projectEnabled[projectId] || [];
      if (current.includes(pluginId)) return s;
      return {
        projectEnabled: {
          ...s.projectEnabled,
          [projectId]: [...current, pluginId],
        },
      };
    }),

  disableForProject: (projectId, pluginId) =>
    set((s) => {
      const current = s.projectEnabled[projectId] || [];
      return {
        projectEnabled: {
          ...s.projectEnabled,
          [projectId]: current.filter((id) => id !== pluginId),
        },
      };
    }),

  loadProjectPluginConfig: (projectId, enabledIds) =>
    set((s) => ({
      projectEnabled: {
        ...s.projectEnabled,
        [projectId]: enabledIds,
      },
    })),

  enableApp: (pluginId) =>
    set((s) => {
      if (s.appEnabled.includes(pluginId)) return s;
      return { appEnabled: [...s.appEnabled, pluginId] };
    }),

  disableApp: (pluginId) =>
    set((s) => ({
      appEnabled: s.appEnabled.filter((id) => id !== pluginId),
    })),

  loadAppPluginConfig: (enabledIds) =>
    set({ appEnabled: enabledIds }),

  setPluginSetting: (scope, pluginId, key, value) =>
    set((s) => {
      const settingsKey = `${scope}:${pluginId}`;
      const current = s.pluginSettings[settingsKey] || {};
      return {
        pluginSettings: {
          ...s.pluginSettings,
          [settingsKey]: { ...current, [key]: value },
        },
      };
    }),

  loadPluginSettings: (settingsKey, settings) =>
    set((s) => ({
      pluginSettings: {
        ...s.pluginSettings,
        [settingsKey]: settings,
      },
    })),

  setSafeModeActive: (active) =>
    set({ safeModeActive: active }),

  removePlugin: (pluginId) =>
    set((s) => {
      const { [pluginId]: _, ...restPlugins } = s.plugins;
      const { [pluginId]: _mod, ...restModules } = s.modules;
      return {
        plugins: restPlugins,
        modules: restModules,
        appEnabled: s.appEnabled.filter((id) => id !== pluginId),
        projectEnabled: Object.fromEntries(
          Object.entries(s.projectEnabled).map(([pid, ids]) => [pid, ids.filter((id) => id !== pluginId)]),
        ),
      };
    }),

  releasePlugin: (pluginId) =>
    set((s) => {
      const { [pluginId]: _, ...plugins } = s.plugins;
      const { [pluginId]: _mod, ...modules } = s.modules;
      return { plugins, modules };
    }),

  recordPermissionViolation: (violation) =>
    set((s) => {
      const updated = [...s.permissionViolations, violation];
      return {
        permissionViolations:
          updated.length > MAX_PERMISSION_VIOLATIONS
            ? updated.slice(updated.length - MAX_PERMISSION_VIOLATIONS)
            : updated,
      };
    }),

  clearPermissionViolation: (pluginId) =>
    set((s) => ({
      permissionViolations: s.permissionViolations.filter((v) => v.pluginId !== pluginId),
    })),

  setPendingPermissions: (pluginId, permissions) =>
    set((s) => {
      const entry = s.plugins[pluginId];
      if (!entry) return s;
      return {
        plugins: {
          ...s.plugins,
          [pluginId]: { ...entry, pendingPermissions: permissions },
        },
      };
    }),

  setPluginTitle: (pluginId, title) =>
    set((s) => ({
      pluginTitles: { ...s.pluginTitles, [pluginId]: title },
    })),

  clearPluginTitle: (pluginId) =>
    set((s) => {
      const { [pluginId]: _, ...rest } = s.pluginTitles;
      return { pluginTitles: rest };
    }),
}));
