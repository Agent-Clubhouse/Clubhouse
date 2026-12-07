import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type {
  PluginBrokerHostForwardReply,
  PluginBrokerHostForwardRequest,
} from '../shared/plugin-broker-protocol';

export const plugin = {
  plugin: {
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
  },
};
