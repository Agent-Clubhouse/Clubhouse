import type {
  PluginContext,
  PluginManifest,
  WorkspaceAPI,
  WorkspaceReadonlyAPI,
  WorkspaceProjectAPI,
  DirectoryEntry,
  Disposable,
} from '../../shared/plugin-types';
import type { FileNode } from '../../shared/types';
import { hasPermission, handlePermissionViolation } from './plugin-api-shared';
import { resolvePath, computeWorkspaceRoot, filesUnder } from './plugin-api-files';
import { rendererLog } from './renderer-logger';
import { pluginDiagNamespace } from '../../shared/telemetry/diag';
import { usePluginStore } from './plugin-store';
import { useProjectStore } from '../stores/projectStore';

/** Global counter for unique workspace watch subscription IDs. */
let _workspaceWatchIdCounter = 0;

/**
 * Creates a file watch for workspace directories.
 * Shared by WorkspaceAPI, WorkspaceReadonlyAPI, and WorkspaceProjectAPI.
 */
function createWorkspaceWatch(
  ctx: PluginContext,
  basePath: string,
  glob: string,
  callback: (events: import('../../shared/plugin-types').FileEvent[]) => void,
): Disposable {
  const watchId = `workspace:${ctx.pluginId}:${++_workspaceWatchIdCounter}`;
  const fullGlob = `${basePath}/${glob}`;

  window.clubhouse.file.watchStart(watchId, fullGlob).catch((err: Error) => {
    rendererLog(pluginDiagNamespace(ctx.pluginId), 'error', `Failed to start workspace watch: ${err.message}`);
  });

  const handler = (_event: unknown, data: { watchId: string; events: import('../../shared/plugin-types').FileEvent[] }) => {
    if (data.watchId === watchId) {
      callback(data.events);
    }
  };
  window.clubhouse.file.onWatchEvent(handler);

  return {
    dispose() {
      window.clubhouse.file.offWatchEvent(handler);
      window.clubhouse.file.watchStop(watchId).catch(() => {});
    },
  };
}

/** The file operations on a workspace folder. Each API picks the ones it offers, so another plugin's workspace stays read-only. */
function workspaceFiles(root: string) {
  const files = filesUnder(root);
  return {
    ...files,

    async exists(relativePath: string): Promise<boolean> {
      try {
        await files.stat(relativePath);
        return true;
      } catch {
        return false;
      }
    },

    async listDir(relativePath = '.'): Promise<DirectoryEntry[]> {
      const nodes = await files.readTree(relativePath, { depth: 1 });
      return nodes.map((n) => ({
        name: n.name,
        path: n.path,
        isDirectory: n.isDirectory,
      }));
    },
  };
}

export function createWorkspaceAPI(ctx: PluginContext, manifest?: PluginManifest): WorkspaceAPI {
  const workspaceRoot = computeWorkspaceRoot(ctx.pluginId);
  const files = workspaceFiles(workspaceRoot);

  return {
    get root(): string {
      return workspaceRoot;
    },

    readFile: files.readFile,
    writeFile: files.writeFile,
    mkdir: files.mkdir,
    delete: files.delete,
    stat: files.stat,
    exists: files.exists,
    listDir: files.listDir,

    async readTree(relativePath = '.', opts?: { depth?: number }): Promise<FileNode[]> {
      const fullPath = resolvePath(workspaceRoot, relativePath);
      return window.clubhouse.file.readTree(fullPath, { depth: opts?.depth });
    },

    watch(glob: string, cb: (events: import('../../shared/plugin-types').FileEvent[]) => void): Disposable {
      if (!hasPermission(manifest, 'workspace.watch')) {
        throw new Error(`Plugin '${ctx.pluginId}' requires 'workspace.watch' permission to use api.workspace.watch()`);
      }
      return createWorkspaceWatch(ctx, workspaceRoot, glob, cb);
    },

    forPlugin(targetPluginId: string): WorkspaceReadonlyAPI {
      if (!hasPermission(manifest, 'workspace.cross-plugin')) {
        handlePermissionViolation(ctx.pluginId, 'workspace.cross-plugin', 'workspace.forPlugin()');
        throw new Error(`Plugin '${ctx.pluginId}' requires 'workspace.cross-plugin' permission to use api.workspace.forPlugin()`);
      }

      // Validate target plugin has workspace.shared permission (bilateral consent)
      const targetEntry = usePluginStore.getState().plugins[targetPluginId];
      if (!targetEntry) {
        throw new Error(`Target plugin not found: ${targetPluginId}`);
      }
      if (!hasPermission(targetEntry.manifest, 'workspace.shared')) {
        throw new Error(
          `Target plugin '${targetPluginId}' does not declare 'workspace.shared' permission. ` +
          'Cross-plugin workspace access requires bilateral consent.',
        );
      }

      const targetRoot = computeWorkspaceRoot(targetPluginId);
      const targetFiles = workspaceFiles(targetRoot);
      return {
        get root(): string {
          return targetRoot;
        },
        readFile: targetFiles.readFile,
        stat: targetFiles.stat,
        exists: targetFiles.exists,
        listDir: targetFiles.listDir,
        watch(glob: string, cb: (events: import('../../shared/plugin-types').FileEvent[]) => void): Disposable {
          if (!hasPermission(manifest, 'workspace.watch')) {
            throw new Error(`Plugin '${ctx.pluginId}' requires 'workspace.watch' permission to use workspace.forPlugin().watch()`);
          }
          return createWorkspaceWatch(ctx, targetRoot, glob, cb);
        },
      };
    },

    forProject(projectId: string): WorkspaceProjectAPI {
      if (!hasPermission(manifest, 'workspace.cross-project')) {
        handlePermissionViolation(ctx.pluginId, 'workspace.cross-project', 'workspace.forProject()');
        throw new Error(`Plugin '${ctx.pluginId}' requires 'workspace.cross-project' permission to use api.workspace.forProject()`);
      }

      // Validate target project exists
      const project = useProjectStore.getState().projects.find((p) => p.id === projectId);
      if (!project) {
        throw new Error(`Target project not found: ${projectId}`);
      }

      // Bilateral consent: target project must have this plugin enabled
      // App-scoped plugins are implicitly enabled in all projects
      const { projectEnabled, appEnabled } = usePluginStore.getState();
      if (!appEnabled.includes(ctx.pluginId)) {
        const enabledInTarget = projectEnabled[projectId] || [];
        if (!enabledInTarget.includes(ctx.pluginId)) {
          throw new Error(
            `Plugin '${ctx.pluginId}' is not enabled in target project '${project.name}'. ` +
            'Cross-project workspace access requires the plugin to be enabled in both projects.',
          );
        }
      }

      const projectRoot = `${project.path}/.clubhouse/plugin-data/${ctx.pluginId}`;
      const projectFiles = workspaceFiles(projectRoot);
      return {
        get projectPath(): string {
          return project.path;
        },
        get projectId(): string {
          return projectId;
        },
        readFile: projectFiles.readFile,
        writeFile: projectFiles.writeFile,
        exists: projectFiles.exists,
        listDir: projectFiles.listDir,
        watch(glob: string, cb: (events: import('../../shared/plugin-types').FileEvent[]) => void): Disposable {
          if (!hasPermission(manifest, 'workspace.watch')) {
            throw new Error(`Plugin '${ctx.pluginId}' requires 'workspace.watch' permission to use workspace.forProject().watch()`);
          }
          return createWorkspaceWatch(ctx, projectRoot, glob, cb);
        },
      };
    },
  };
}
