import { remoteFiles } from './remote-files';
import type { PluginContext, PluginManifest, FileEvent, FilesAPI, Disposable } from '../../shared/plugin-types';
import type { FileSearchOptions } from '../../shared/types';
import { hasPermission, requirePermission } from './plugin-api-shared';
import { rendererLog } from './renderer-logger';
import { pluginDiagNamespace } from '../../shared/telemetry/diag';
import { usePluginStore } from './plugin-store';
import { isRemoteProjectId, parseNamespacedId } from '../stores/remoteProjectStore';

/** Global counter for unique file watch subscription IDs. */
let _watchIdCounter = 0;
let _watchSubscriptionIdCounter = 0;

interface SharedWatchRegistration {
  subscribers: Map<number, (events: FileEvent[]) => void>;
  stop(): void;
}

const projectWatchRegistry = new Map<string, SharedWatchRegistration>();

function hostPathSeparator(basePath: string): '/' | '\\' {
  return /^[A-Za-z]:[\\/]/.test(basePath) || basePath.startsWith('\\\\') ? '\\' : '/';
}

function normalizeHostPath(value: string, separator: '/' | '\\'): string {
  const isUnc = separator === '\\' && value.startsWith('\\\\');
  const normalized = value.replace(/[\\/]+/g, separator);
  return isUnc ? `\\\\${normalized.replace(/^\\+/, '')}` : normalized;
}

function joinHostPath(basePath: string, ...segments: string[]): string {
  const separator = hostPathSeparator(basePath);
  const normalizedBase = normalizeHostPath(basePath, separator).replace(/[\\/]+$/, '');
  const normalizedSegments = segments.map((segment) =>
    normalizeHostPath(segment, separator).replace(/^[\\/]+|[\\/]+$/g, ''),
  );
  return [normalizedBase, ...normalizedSegments].filter(Boolean).join(separator);
}

/** Watches files on this computer until the returned function is called. `kind` names the watch in a failure. */
export function startFileWatch(pluginId: string, watchId: string, fullGlob: string, kind: string, callback: (events: FileEvent[]) => void): () => void {
  window.clubhouse.file.watchStart(watchId, fullGlob).catch((err: Error) => {
    rendererLog(pluginDiagNamespace(pluginId), 'error', `Failed to start ${kind} watch: ${err.message}`);
  });
  const handler = (_event: unknown, data: { watchId: string; events: FileEvent[] }) => {
    if (data.watchId === watchId) callback(data.events);
  };
  window.clubhouse.file.onWatchEvent(handler);
  return () => {
    window.clubhouse.file.offWatchEvent(handler);
    window.clubhouse.file.watchStop(watchId).catch(() => {});
  };
}

export function resolvePath(projectPath: string, relativePath: string): string {
  const separator = hostPathSeparator(projectPath);
  const normalizedProject = normalizeHostPath(projectPath, separator).replace(/[\\/]+$/, '');
  const isAbsolute = /^[\\/]/.test(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath);
  const normalizedResolved = isAbsolute
    ? normalizeHostPath(relativePath, separator)
    : joinHostPath(normalizedProject, relativePath);

  // Check for path traversal via ..
  if (normalizedResolved.includes(`${separator}..${separator}`) ||
      normalizedResolved.endsWith(`${separator}..`) ||
      normalizedResolved === '..') {
    throw new Error('Path traversal is not allowed');
  }

  // Windows paths compare case-insensitively; POSIX paths do not.
  const comparisonProject = separator === '\\' ? normalizedProject.toLowerCase() : normalizedProject;
  const comparisonResolved = separator === '\\' ? normalizedResolved.toLowerCase() : normalizedResolved;
  if (!comparisonResolved.startsWith(comparisonProject + separator) && comparisonResolved !== comparisonProject) {
    throw new Error('Path traversal is not allowed');
  }

  return normalizedResolved;
}

/** ~/.clubhouse/plugin-data/{pluginId} */
function pluginDataRoot(pluginId: string): string {
  const home = typeof process !== 'undefined'
    ? (process.env.HOME || process.env.USERPROFILE)
    : undefined;
  return joinHostPath(home || '/tmp', '.clubhouse', 'plugin-data', pluginId);
}

/**
 * Compute the stable, absolute data directory for a plugin.
 * App-scoped: ~/.clubhouse/plugin-data/{pluginId}/files
 * Project-scoped: ~/.clubhouse/plugin-data/{pluginId}/files/{projectId}
 */
export function computeDataDir(pluginId: string, projectId?: string): string {
  const base = joinHostPath(pluginDataRoot(pluginId), 'files');
  return projectId ? joinHostPath(base, projectId) : base;
}

/**
 * Compute the workspace root for a plugin.
 * All plugins: ~/.clubhouse/plugin-data/{pluginId}/workspace
 */
export function computeWorkspaceRoot(pluginId: string): string {
  return joinHostPath(pluginDataRoot(pluginId), 'workspace');
}

/** The local file operations on paths under `root`. Every path is refused if it leaves `root`. */
export function filesUnder(root: string): Omit<FilesAPI, 'dataDir' | 'forRoot' | 'watch'> {
  return {
    async readTree(relativePath = '.', options?: { includeHidden?: boolean; depth?: number }) {
      return window.clubhouse.file.readTree(resolvePath(root, relativePath), options);
    },
    async readFile(relativePath: string) {
      return window.clubhouse.file.read(resolvePath(root, relativePath));
    },
    async readBinary(relativePath: string) {
      return window.clubhouse.file.readBinary(resolvePath(root, relativePath));
    },
    async writeFile(relativePath: string, content: string) {
      await window.clubhouse.file.write(resolvePath(root, relativePath), content);
    },
    async stat(relativePath: string) {
      return window.clubhouse.file.stat(resolvePath(root, relativePath));
    },
    async rename(oldRelativePath: string, newRelativePath: string) {
      await window.clubhouse.file.rename(resolvePath(root, oldRelativePath), resolvePath(root, newRelativePath));
    },
    async copy(srcRelativePath: string, destRelativePath: string) {
      await window.clubhouse.file.copy(resolvePath(root, srcRelativePath), resolvePath(root, destRelativePath));
    },
    async mkdir(relativePath: string) {
      await window.clubhouse.file.mkdir(resolvePath(root, relativePath));
    },
    async delete(relativePath: string) {
      await window.clubhouse.file.delete(resolvePath(root, relativePath));
    },
    async showInFolder(relativePath: string) {
      await window.clubhouse.file.showInFolder(resolvePath(root, relativePath));
    },
    async search(query: string, options?: FileSearchOptions) {
      return window.clubhouse.file.search(root, query, options);
    },
  };
}

/** Creates a FilesAPI scoped to an arbitrary base path (for external roots). forRoot() throws (no nesting). */
export function createFilesAPIForRoot(basePath: string): FilesAPI {
  return {
    get dataDir(): string {
      throw new Error('dataDir is not available on external root FilesAPI');
    },
    ...filesUnder(basePath),
    forRoot(): FilesAPI {
      throw new Error('forRoot() cannot be called on an external root FilesAPI (no nesting)');
    },
    watch(): Disposable {
      throw new Error('watch() is not available on external root FilesAPI');
    },
  };
}

export function createFilesAPI(ctx: PluginContext, manifest?: PluginManifest): FilesAPI {
  const { projectPath } = ctx;
  if (!projectPath) {
    throw new Error('FilesAPI requires projectPath');
  }

  // Remote project: proxy file operations through annex client
  if (ctx.projectId && isRemoteProjectId(ctx.projectId)) {
    const parsed = parseNamespacedId(ctx.projectId);
    if (!parsed) throw new Error('Invalid remote project ID');
    const { satelliteId, agentId: origProjectId } = parsed;
    const files = remoteFiles(satelliteId, origProjectId, projectPath, undefined, () => hasPermission(manifest, 'files.watch'));
    return { dataDir: computeDataDir(ctx.pluginId, ctx.projectId), ...files };
  }

  return {
    dataDir: computeDataDir(ctx.pluginId, ctx.projectId),
    ...filesUnder(projectPath),
    forRoot(rootName: string): FilesAPI {
      requirePermission(ctx.pluginId, manifest, 'files.external', ' to use api.files.forRoot()');
      if (!manifest?.externalRoots) {
        throw new Error(`Plugin '${ctx.pluginId}' has no externalRoots declared`);
      }
      const rootEntry = manifest.externalRoots.find((r) => r.root === rootName);
      if (!rootEntry) {
        throw new Error(`Unknown external root "${rootName}" — not declared in plugin manifest`);
      }
      // Read the base path from plugin settings via the declared settingKey
      const settingsKey = (ctx.scope === 'project' || ctx.scope === 'dual') && ctx.projectId
        ? `${ctx.projectId}:${ctx.pluginId}`
        : `app:${ctx.pluginId}`;
      const allSettings = usePluginStore.getState().pluginSettings[settingsKey] || {};
      let basePath = allSettings[rootEntry.settingKey] as string | undefined;
      if (!basePath || typeof basePath !== 'string') {
        throw new Error(`External root "${rootName}" setting "${rootEntry.settingKey}" is not configured`);
      }
      // Expand tilde to home directory
      if (basePath.startsWith('~/') || basePath === '~') {
        const home = typeof process !== 'undefined' ? process.env.HOME : undefined;
        if (home) {
          basePath = basePath === '~' ? home : `${home}${basePath.slice(1)}`;
        }
      }
      // Resolve relative paths against project root
      if (!basePath.startsWith('/') && ctx.projectPath) {
        basePath = `${ctx.projectPath}/${basePath}`;
      }
      return createFilesAPIForRoot(basePath);
    },
    watch(glob: string, callback: (events: FileEvent[]) => void): Disposable {
      requirePermission(ctx.pluginId, manifest, 'files.watch', ' to use api.files.watch()');
      const key = `${projectPath}:${glob}`;
      let registration = projectWatchRegistry.get(key);
      if (!registration) {
        const subscribers: SharedWatchRegistration['subscribers'] = new Map();
        const watchId = `plugin:${ctx.pluginId}:${++_watchIdCounter}`;
        registration = {
          subscribers,
          stop: startFileWatch(ctx.pluginId, watchId, `${projectPath}/${glob}`, 'file', (events) => {
            for (const subscriber of subscribers.values()) subscriber(events);
          }),
        };
        projectWatchRegistry.set(key, registration);
      }

      const subscriptionId = ++_watchSubscriptionIdCounter;
      const { subscribers, stop } = registration;
      subscribers.set(subscriptionId, callback);

      return {
        dispose() {
          if (!subscribers.delete(subscriptionId) || subscribers.size > 0) return;
          projectWatchRegistry.delete(key);
          stop();
        },
      };
    },
  };
}
