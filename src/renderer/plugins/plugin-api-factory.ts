import type {
  PluginContext,
  PluginAPI,
  PluginRenderMode,
  PluginManifest,
  PluginContextInfo,
  PluginPermission,
} from '../../shared/plugin-types';
import { bindPluginContext, gated, hasPermission } from './plugin-api-shared';
import { createStorageAPI } from './plugin-api-storage';
import { createProjectAPI, createProjectsAPI, createGitAPI } from './plugin-api-project';
import { createUIAPI, createCommandsAPI, createEventsAPI, createNavigationAPI, createWidgetsAPI } from './plugin-api-ui';
import { createSettingsAPI } from './plugin-api-settings';
import { createAgentsAPI } from './plugin-api-agents';
import { createFilesAPI } from './plugin-api-files';
import { createWorkspaceAPI } from './plugin-api-workspace';
import { createBadgesAPI } from './plugin-api-badges';
import { createAgentConfigAPI } from './plugin-api-agent-config';
import { createTerminalAPI } from './plugin-api-terminal';
import { createLoggingAPI } from './plugin-api-logging';
import { createProcessAPI } from './plugin-api-process';
import { createSoundsAPI } from './plugin-api-sounds';
import { createThemeAPI } from './plugin-api-theme';
import { createCanvasAPI } from './plugin-api-canvas';
import { createWindowAPI } from './plugin-api-window';
import { createAnnexAPI } from './plugin-api-annex';
import { createRemovedMcpAPI } from './plugin-api-removed';

// Re-export test helpers and utilities used by external consumers
export { _resetEnforcedViolations } from './plugin-api-shared';
export { computeDataDir, computeWorkspaceRoot } from './plugin-api-files';
export { _resetBadgeStoreCache } from './plugin-api-badges';

export function createPluginAPI(ctx: PluginContext, mode?: PluginRenderMode, manifest?: PluginManifest): PluginAPI {
  // Capture the activation context once. API methods use this ID even if the
  // caller later mutates its context or borrows a method with a different `this`.
  // This does not isolate same-realm code from the shared preload bridge (#2080).
  ctx = bindPluginContext(ctx);

  // Ref used to pass the fully-constructed API to createCanvasAPI without a circular reference.
  // By the time a plugin calls api.canvas.registerWidgetType(), api is already assigned.
  const apiRef: { current: PluginAPI | null } = { current: null };

  const effectiveMode = mode || (ctx.scope === 'app' ? 'app' : 'project');
  const isDual = ctx.scope === 'dual';

  // For dual-scope plugins, project API is available only in project mode
  const projectAvailable = ctx.scope === 'project' || (isDual && effectiveMode === 'project');
  // For dual-scope plugins, projects API is always available; for single scope it depends.
  // v0.8+: project-scoped plugins can also access projects API (lifted scope restriction).
  const apiVersion = manifest?.engine?.api ?? 0;
  const projectsAvailable = ctx.scope === 'app' || isDual || (ctx.scope === 'project' && apiVersion >= 0.8);
  const scopeLabel = effectiveMode === 'app' ? 'app' : ctx.scope;


  const contextInfo: PluginContextInfo = {
    mode: effectiveMode,
    projectId: ctx.projectId,
    projectPath: ctx.projectPath,
  };

  /** An API namespace behind its permission, and behind the scope check when `available` says it may be missing. */
  const gate = <T,>(apiName: string, permission: PluginPermission, construct: () => T, available = true, scope = scopeLabel): T =>
    gated(available, scope, apiName, permission, ctx.pluginId, manifest, construct);

  const api: PluginAPI = {
    project: gate('project', 'files', () => createProjectAPI(ctx), projectAvailable && !!ctx.projectPath && !!ctx.projectId),
    projects: gate('projects', 'projects', () => createProjectsAPI(), projectsAvailable, 'project'),
    git: gate('git', 'git', () => createGitAPI(ctx), projectAvailable && !!ctx.projectPath),
    storage: gate('storage', 'storage', () => createStorageAPI(ctx)),
    ui: gate('ui', 'notifications', () => createUIAPI(ctx)),
    commands: gate('commands', 'commands', () => createCommandsAPI(ctx)),
    events: gate('events', 'events', () => createEventsAPI()),
    settings: createSettingsAPI(ctx), // always available
    agents: gate('agents', 'agents', () => createAgentsAPI(ctx, manifest)),
    navigation: gate('navigation', 'navigation', () => createNavigationAPI()),
    widgets: gate('widgets', 'widgets', () => createWidgetsAPI()),
    terminal: gate('terminal', 'terminal', () => createTerminalAPI(ctx)),
    logging: gate('logging', 'logging', () => createLoggingAPI(ctx)),
    files: gate('files', 'files', () => createFilesAPI(ctx, manifest), projectAvailable && !!ctx.projectPath),
    process: gate(
      'process', 'process', () => createProcessAPI(ctx, manifest),
      (projectAvailable && !!ctx.projectPath) || hasPermission(manifest, 'process'),
    ),
    badges: gate('badges', 'badges', () => createBadgesAPI(ctx)),
    agentConfig: gate(
      'agentConfig', 'agent-config', () => createAgentConfigAPI(ctx, manifest),
      // Available in project mode (as before), OR in app/dual-app mode when plugin has cross-project permission
      (projectAvailable && !!ctx.projectPath) || hasPermission(manifest, 'agent-config.cross-project'),
    ),
    sounds: gate('sounds', 'sounds', () => createSoundsAPI()),
    theme: gate('theme', 'theme', () => createThemeAPI(ctx)),
    workspace: gate('workspace', 'workspace', () => createWorkspaceAPI(ctx, manifest)),
    canvas: gate('canvas', 'canvas', () => createCanvasAPI(ctx, manifest, () => apiRef.current!)),
    window: createWindowAPI(ctx, manifest), // always available (v0.8+)
    annex: gate('annex', 'annex', () => createAnnexAPI(ctx)),
    mcp: createRemovedMcpAPI(ctx), // removed in Clubhouse 1.0: every method rejects
    context: contextInfo, // always available
  };

  // The Hub was removed, and `api.hub` with it, from API 0.9. A plugin on an
  // older API (0.7 or 0.8) that only reads it still gets the empty namespace
  // it always had. Keep this until 0.7 and 0.8 are removed (#2757).
  if ((manifest?.engine?.api ?? 0.9) < 0.9) {
    Object.defineProperty(api, 'hub', { value: Object.freeze({}), enumerable: true });
  }

  apiRef.current = api;
  return api;
}
