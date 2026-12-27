import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { ProjectPluginInjections } from '../shared/types';

export const plugin = {
  plugin: {
  discoverCommunity: request<[]>(IPC.PLUGIN.DISCOVER_COMMUNITY, 0),
  loadModuleSource: (filePath: string) =>
    ipcRenderer.invoke(IPC.PLUGIN.LOAD_MODULE_SOURCE, filePath) as Promise<string>,
  storageRead: request<[req: { pluginId: string; scope: string; key: string; projectPath?: string }]>(IPC.PLUGIN.STORAGE_READ, 1),
  storageWrite: request<[req: { pluginId: string; scope: string; key: string; value: unknown; projectPath?: string }]>(
    IPC.PLUGIN.STORAGE_WRITE, 1),
  storageDelete: request<[req: { pluginId: string; scope: string; key: string; projectPath?: string }]>(IPC.PLUGIN.STORAGE_DELETE, 1),
  storageList: request<[req: { pluginId: string; scope: string; projectPath?: string }]>(IPC.PLUGIN.STORAGE_LIST, 1),
  startupMarkerWrite: request<[enabledPlugins: string[]]>(IPC.PLUGIN.STARTUP_MARKER_WRITE, 1),
  startupMarkerClear: request<[]>(IPC.PLUGIN.STARTUP_MARKER_CLEAR, 0),
  isSafeModeActive: request<[], boolean>(IPC.PLUGIN.SAFE_MODE_ACTIVE, 0),
  mkdir: request<[pluginId: string, scope: string, relativePath: string, projectPath?: string]>(IPC.PLUGIN.MKDIR, 4),
  uninstall: request<[pluginId: string]>(IPC.PLUGIN.UNINSTALL, 1),
  listProjectInjections: request<[pluginId: string, projectPath: string], ProjectPluginInjections>(IPC.PLUGIN.LIST_PROJECT_INJECTIONS, 2),
  cleanupProjectInjections: request<[pluginId: string, projectPath: string], void>(IPC.PLUGIN.CLEANUP_PROJECT_INJECTIONS, 2),
  listOrphanedPluginIds: request<[projectPath: string, knownPluginIds: string[]], string[]>(IPC.PLUGIN.LIST_ORPHANED_PLUGIN_IDS, 2),
  refreshManifestFromDisk: request<[pluginId: string]>(IPC.PLUGIN.REFRESH_MANIFEST_FROM_DISK, 1),
  /** A paired computer saved a plugin directory setting; the value is already in storage. */
  onSettingSynced: subscription<[change: { pluginId: string; scope: string; key: string; value: unknown }]>(IPC.PLUGIN.SETTING_SYNCED),
  },
};
