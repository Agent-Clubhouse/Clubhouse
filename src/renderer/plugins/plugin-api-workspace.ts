import type {
  PluginContext,
  PluginManifest,
  WorkspaceAPI,
  WorkspaceReadonlyAPI,
  WorkspaceProjectAPI,
  DirectoryEntry,
} from '../../shared/plugin-types';
import { pickFields } from '../../shared/records';
import type { FileNode } from '../../shared/types';
import { hasPermission, requireEnabledInProject, requirePermission } from './plugin-api-shared';
import { resolvePath, computeWorkspaceRoot, filesUnder, startFileWatch } from './plugin-api-files';
import { usePluginStore } from './plugin-store';
import { useProjectStore } from '../stores/projectStore';

/** Global counter for unique workspace watch subscription IDs. */
let _workspaceWatchIdCounter = 0;

/** The file operations on a workspace folder. Each API picks the ones it offers, so another plugin's workspace stays read-only. */
function workspaceFiles(root: string) {
  const files = filesUnder(root);
  return {
    ...files,

    async exists(relativePath: string): Promise<boolean> {
      try {
        await files.stat(relativePath);
        return true;
      } catch { // telemetry-exempt: a failed stat is the answer: the path does not exist.
        return false;
      }
    },

    async listDir(relativePath = '.'): Promise<DirectoryEntry[]> {
      const nodes = await files.readTree(relativePath, { depth: 1 });
      return nodes.map(({ name, path, isDirectory }) => ({ name, path, isDirectory }));
    },
  };
}

export function createWorkspaceAPI(ctx: PluginContext, manifest?: PluginManifest): WorkspaceAPI {
  const workspaceRoot = computeWorkspaceRoot(ctx.pluginId);
  const files = workspaceFiles(workspaceRoot);
  const watchUnder = (root: string, apiName: string): WorkspaceAPI['watch'] => (glob, cb) => {
    requirePermission(ctx.pluginId, manifest, 'workspace.watch', ` to use ${apiName}`);
    return { dispose: startFileWatch(ctx.pluginId, `workspace:${ctx.pluginId}:${++_workspaceWatchIdCounter}`, `${root}/${glob}`, 'workspace', cb) };
  };

  return {
    get root(): string {
      return workspaceRoot;
    },

    ...pickFields(files, ['readFile', 'writeFile', 'mkdir', 'delete', 'stat', 'exists', 'listDir']),

    async readTree(relativePath = '.', opts?: { depth?: number }): Promise<FileNode[]> {
      return window.clubhouse.file.readTree(resolvePath(workspaceRoot, relativePath), { depth: opts?.depth });
    },

    watch: watchUnder(workspaceRoot, 'api.workspace.watch()'),

    forPlugin(targetPluginId: string): WorkspaceReadonlyAPI {
      requirePermission(ctx.pluginId, manifest, 'workspace.cross-plugin', ' to use api.workspace.forPlugin()', 'workspace.forPlugin()');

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
      return {
        get root(): string {
          return targetRoot;
        },
        ...pickFields(workspaceFiles(targetRoot), ['readFile', 'stat', 'exists', 'listDir']),
        watch: watchUnder(targetRoot, 'workspace.forPlugin().watch()'),
      };
    },

    forProject(projectId: string): WorkspaceProjectAPI {
      requirePermission(ctx.pluginId, manifest, 'workspace.cross-project', ' to use api.workspace.forProject()', 'workspace.forProject()');

      // Validate target project exists
      const project = useProjectStore.getState().projects.find((p) => p.id === projectId);
      if (!project) {
        throw new Error(`Target project not found: ${projectId}`);
      }

      // Bilateral consent: target project must have this plugin enabled
      requireEnabledInProject(ctx.pluginId, project, 'workspace access');

      const projectRoot = `${project.path}/.clubhouse/plugin-data/${ctx.pluginId}`;
      return {
        get projectPath(): string {
          return project.path;
        },
        get projectId(): string {
          return projectId;
        },
        ...pickFields(workspaceFiles(projectRoot), ['readFile', 'writeFile', 'exists', 'listDir']),
        watch: watchUnder(projectRoot, 'workspace.forProject().watch()'),
      };
    },
  };
}
