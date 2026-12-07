import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { PLUGIN_ISOLATED_RUNTIME_ARG } from '../shared/plugin-protocol-url';
import type {
  PluginBrokerHostForwardReply,
  PluginBrokerHostForwardRequest,
} from '../shared/plugin-broker-protocol';
import type {
  IsolatedPluginActivateRequest,
  IsolatedPluginActivateResponse,
  IsolatedPluginDeactivateRequest,
  IsolatedPluginRetiredEvent,
} from '../shared/plugin-isolation-runtime-types';

export const plugin = {
  plugin: {
  /** Internal gate: always false in production; true only when main passed the unpackaged dev/E2E arg. */
  isolationEnabled: process.argv.includes(PLUGIN_ISOLATED_RUNTIME_ARG),
  discoverCommunity: () =>
    ipcRenderer.invoke(IPC.PLUGIN.DISCOVER_COMMUNITY),
  loadModuleSource: (filePath: string) =>
    ipcRenderer.invoke(IPC.PLUGIN.LOAD_MODULE_SOURCE, filePath) as Promise<string>,
  storageRead: (req: { pluginId: string; scope: string; key: string; projectPath?: string }) =>
    ipcRenderer.invoke(IPC.PLUGIN.STORAGE_READ, req),
  storageWrite: (req: { pluginId: string; scope: string; key: string; value: unknown; projectPath?: string }) =>
    ipcRenderer.invoke(IPC.PLUGIN.STORAGE_WRITE, req),
  storageDelete: (req: { pluginId: string; scope: string; key: string; projectPath?: string }) =>
    ipcRenderer.invoke(IPC.PLUGIN.STORAGE_DELETE, req),
  storageList: (req: { pluginId: string; scope: string; projectPath?: string }) =>
    ipcRenderer.invoke(IPC.PLUGIN.STORAGE_LIST, req),
  startupMarkerWrite: (enabledPlugins: string[]) =>
    ipcRenderer.invoke(IPC.PLUGIN.STARTUP_MARKER_WRITE, enabledPlugins),
  startupMarkerClear: () =>
    ipcRenderer.invoke(IPC.PLUGIN.STARTUP_MARKER_CLEAR),
  isSafeModeActive: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC.PLUGIN.SAFE_MODE_ACTIVE),
  mkdir: (pluginId: string, scope: string, relativePath: string, projectPath?: string) =>
    ipcRenderer.invoke(IPC.PLUGIN.MKDIR, pluginId, scope, relativePath, projectPath),
  uninstall: (pluginId: string) =>
    ipcRenderer.invoke(IPC.PLUGIN.UNINSTALL, pluginId),
  listProjectInjections: (pluginId: string, projectPath: string): Promise<{
    skills: string[];
    agentTemplates: string[];
    hasInstructions: boolean;
    permissionAllowCount: number;
    permissionDenyCount: number;
    mcpServerNames: string[];
  }> =>
    ipcRenderer.invoke(IPC.PLUGIN.LIST_PROJECT_INJECTIONS, pluginId, projectPath),
  cleanupProjectInjections: (pluginId: string, projectPath: string): Promise<void> =>
    ipcRenderer.invoke(IPC.PLUGIN.CLEANUP_PROJECT_INJECTIONS, pluginId, projectPath),
  listOrphanedPluginIds: (projectPath: string, knownPluginIds: string[]): Promise<string[]> =>
    ipcRenderer.invoke(IPC.PLUGIN.LIST_ORPHANED_PLUGIN_IDS, projectPath, knownPluginIds),
  refreshManifestFromDisk: (pluginId: string) =>
    ipcRenderer.invoke(IPC.PLUGIN.REFRESH_MANIFEST_FROM_DISK, pluginId),
  /** A paired computer saved a plugin directory setting; the value is already in storage. */
  onSettingSynced: (callback: (change: { pluginId: string; scope: string; key: string; value: unknown }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: { pluginId: string; scope: string; key: string; value: unknown }) => callback(change);
    ipcRenderer.on(IPC.PLUGIN.SETTING_SYNCED, listener);
    return () => { ipcRenderer.removeListener(IPC.PLUGIN.SETTING_SYNCED, listener); };
  },
  /** Host-only listener for PluginBroker forwarded host-state requests (#4939; dormant in step 3). */
  onBrokerHostRequest: (callback: (req: PluginBrokerHostForwardRequest) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, req: PluginBrokerHostForwardRequest) => callback(req);
    ipcRenderer.on(IPC.PLUGIN.BROKER_HOST_REQUEST, listener);
    return () => { ipcRenderer.removeListener(IPC.PLUGIN.BROKER_HOST_REQUEST, listener); };
  },
  /** Host-only reply for a PluginBroker forwarded host-state request (#4939; dormant in step 3). */
  replyBrokerHostRequest: (reply: PluginBrokerHostForwardReply): Promise<boolean> =>
    ipcRenderer.invoke(IPC.PLUGIN.BROKER_HOST_REPLY, reply),
  /** Host-only: prepare an isolated plugin runtime activation and mint its broker port (#4939 step 4, dormant). */
  isolatedActivate: (req: IsolatedPluginActivateRequest): Promise<IsolatedPluginActivateResponse> =>
    ipcRenderer.invoke(IPC.PLUGIN.ISOLATED_ACTIVATE, req),
  /** Host-only: tear down an isolated plugin runtime activation (#4939 step 4, dormant). */
  isolatedDeactivate: (req: IsolatedPluginDeactivateRequest): Promise<boolean> =>
    process.argv.includes(PLUGIN_ISOLATED_RUNTIME_ARG)
      ? ipcRenderer.invoke(IPC.PLUGIN.ISOLATED_DEACTIVATE, req)
      : Promise.resolve(false),
  /** Host-only: subscribe to main-side watchdog retirement notifications (#4939 step 4, dormant). */
  onIsolatedRetired: (callback: (event: IsolatedPluginRetiredEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: IsolatedPluginRetiredEvent) => callback(payload);
    ipcRenderer.on(IPC.PLUGIN.ISOLATED_RETIRED, listener);
    return () => { ipcRenderer.removeListener(IPC.PLUGIN.ISOLATED_RETIRED, listener); };
  },
  /** Host-only: mirror a plugin's pending-approval state to main's PluginBroker (#4939 step 4, dormant). */
  setPendingApproval: (pluginId: string, pending: boolean): Promise<number> =>
    process.argv.includes(PLUGIN_ISOLATED_RUNTIME_ARG)
      ? ipcRenderer.invoke(IPC.PLUGIN.SET_PENDING_APPROVAL, pluginId, pending)
      : Promise.resolve(0),
  },
};
