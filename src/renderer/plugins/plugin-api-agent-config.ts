import type {
  PluginContext,
  PluginManifest,
  AgentConfigAPI,
  AgentConfigTargetOptions,
  PluginPermission,
} from '../../shared/plugin-types';
import type { LaunchWrapperConfig, ProjectConfigBreakdown } from '../../shared/types';
import { hasPermission, handlePermissionViolation } from './plugin-api-shared';
import { usePluginStore } from './plugin-store';
import { useProjectStore } from '../stores/projectStore';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../stores/remoteProjectStore';
import { rendererLog } from './renderer-logger';
import { pluginDiagNamespace } from '../../shared/telemetry/diag';

/**
 * Resolves the target project path for a cross-project agentConfig operation.
 * When `opts.projectId` is provided, validates:
 *   1. The plugin has the 'agent-config.cross-project' permission
 *   2. The target project exists
 *   3. The target project has this plugin enabled (bilateral consent)
 * Returns the resolved project path.
 */
/** The project an agentConfig call acts on. Exported for the plugin API's grant table (#3174). */
export function resolveAgentConfigTarget(
  opts: AgentConfigTargetOptions | undefined,
  defaultProjectPath: string | undefined,
  pluginId: string,
  manifest: PluginManifest | undefined,
  defaultProjectId?: string,
): string {
  if (!opts?.projectId) {
    if (defaultProjectId && isRemoteProjectId(defaultProjectId)) {
      return defaultProjectId;
    }
    if (!defaultProjectPath) {
      throw new Error(
        'No project context — pass opts.projectId to target a specific project',
      );
    }
    return defaultProjectPath;
  }

  // 1. Permission check
  if (!hasPermission(manifest, 'agent-config.cross-project')) {
    handlePermissionViolation(pluginId, 'agent-config.cross-project', 'agentConfig (cross-project)');
    throw new Error(
      `Plugin '${pluginId}' requires 'agent-config.cross-project' permission to target other projects`,
    );
  }

  // 2. Resolve target project (local or remote paired host)
  const isRemote = isRemoteProjectId(opts.projectId);
  const project = isRemote
    ? Object.values(useRemoteProjectStore.getState().satelliteProjects).flat().find((p) => p.id === opts.projectId)
    : useProjectStore.getState().projects.find((p) => p.id === opts.projectId);
  if (!project) {
    throw new Error(`Target project not found: ${opts.projectId}`);
  }

  // 3. Bilateral consent: target project must have this plugin enabled
  // App-scoped plugins are implicitly enabled in all projects
  const { projectEnabled, appEnabled } = usePluginStore.getState();
  if (!appEnabled.includes(pluginId)) {
    const enabledInTarget = projectEnabled[opts.projectId] || [];
    if (!enabledInTarget.includes(pluginId)) {
      throw new Error(
        `Plugin '${pluginId}' is not enabled in target project '${project.name}'. ` +
        'Cross-project agent config requires the plugin to be enabled in both projects.',
      );
    }
  }

  return isRemote ? opts.projectId : project.path;
}

/** Per-key serialization queue for local and remote bookkeeping read-modify-writes. */
const bookkeepingQueues = new Map<string, Promise<unknown>>();

function serializeBookkeeping<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = bookkeepingQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch((): undefined => undefined).then(fn);
  bookkeepingQueues.set(queueKey, next);
  void next.finally(() => {
    if (bookkeepingQueues.get(queueKey) === next) {
      bookkeepingQueues.delete(queueKey);
    }
  });
  return next;
}

/** Shared rule extractor so local and remote getPermissionRules produce identical rule strings. */
function extractPluginPermissionRules(rules: readonly string[], pluginId: string): string[] {
  const tag = `/* plugin:${pluginId} */`;
  return rules.filter((r) => r.includes(tag)).map((r) => r.replace(` ${tag}`, ''));
}

export function createAgentConfigAPI(ctx: PluginContext, manifest?: PluginManifest): AgentConfigAPI {
  const { projectPath: defaultProjectPath, projectId: defaultProjectId, pluginId } = ctx;

  // In app mode with cross-project permission, defaultProjectPath may be undefined.
  // All methods must then use opts.projectId to resolve the target.
  if (!defaultProjectPath && !(defaultProjectId && isRemoteProjectId(defaultProjectId)) && !hasPermission(manifest, 'agent-config.cross-project')) {
    throw new Error('AgentConfigAPI requires projectPath');
  }
  const resolveTarget = (opts?: AgentConfigTargetOptions) =>
    resolveAgentConfigTarget(opts, defaultProjectPath, pluginId, manifest, defaultProjectId);

  const pluginSkillPrefix = `plugin-${pluginId}-`;
  const pluginTemplatePrefix = `plugin-${pluginId}-`;
  const storageScope = 'project' as const;

  /** Helper to create scoped storage for a given project path (or remote project id). */
  function storageFor(targetProjectPath: string) {
    if (isRemoteProjectId(targetProjectPath)) {
      const readRemoteMap = async (key: string): Promise<Record<string, unknown>> => {
        const raw = await window.clubhouse.plugin.storageRead({
          pluginId: `_agentconfig:${pluginId}`,
          scope: 'global',
          key: `remote-${key}`,
        });
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
      };
      const withRemoteQueue = <T,>(key: string, fn: () => Promise<T>): Promise<T> =>
        serializeBookkeeping(`${pluginId}:remote-${key}`, fn);
      return {
        async read(key: string): Promise<unknown> {
          return withRemoteQueue(key, async () => {
            const map = await readRemoteMap(key);
            return map[targetProjectPath] ?? null;
          });
        },
        async write(key: string, value: unknown): Promise<void> {
          await withRemoteQueue(key, async () => {
            const map = await readRemoteMap(key);
            map[targetProjectPath] = value;
            await window.clubhouse.plugin.storageWrite({
              pluginId: `_agentconfig:${pluginId}`,
              scope: 'global',
              key: `remote-${key}`,
              value: map,
            });
          });
        },
        async update<T>(key: string, updater: (prev: T | null) => T): Promise<void> {
          await withRemoteQueue(key, async () => {
            const map = await readRemoteMap(key);
            const prev = (map[targetProjectPath] as T | undefined) ?? null;
            map[targetProjectPath] = updater(prev);
            await window.clubhouse.plugin.storageWrite({
              pluginId: `_agentconfig:${pluginId}`,
              scope: 'global',
              key: `remote-${key}`,
              value: map,
            });
          });
        },
        async delete(key: string): Promise<void> {
          await withRemoteQueue(key, async () => {
            const map = await readRemoteMap(key);
            if (!(targetProjectPath in map)) return;
            delete map[targetProjectPath];
            await window.clubhouse.plugin.storageWrite({
              pluginId: `_agentconfig:${pluginId}`,
              scope: 'global',
              key: `remote-${key}`,
              value: map,
            });
          });
        },
        async list(): Promise<string[]> {
          const keys = await window.clubhouse.plugin.storageList({
            pluginId: `_agentconfig:${pluginId}`,
            scope: 'global',
          });
          const out: string[] = [];
          for (const k of keys) {
            if (!k.startsWith('remote-')) continue;
            const logicalKey = k.slice('remote-'.length);
            const map = await withRemoteQueue(logicalKey, () => readRemoteMap(logicalKey));
            if (targetProjectPath in map) out.push(logicalKey);
          }
          return out;
        },
      };
    }
    const withLocalQueue = <T,>(key: string, fn: () => Promise<T>): Promise<T> =>
      serializeBookkeeping(`${pluginId}:local:${targetProjectPath}:${key}`, fn);
    return {
      async read(key: string): Promise<unknown> {
        return withLocalQueue(key, () =>
          window.clubhouse.plugin.storageRead({ pluginId: `_agentconfig:${pluginId}`, scope: storageScope, key, projectPath: targetProjectPath }));
      },
      async write(key: string, value: unknown): Promise<void> {
        await withLocalQueue(key, () =>
          window.clubhouse.plugin.storageWrite({ pluginId: `_agentconfig:${pluginId}`, scope: storageScope, key, value, projectPath: targetProjectPath }));
      },
      async update<T>(key: string, updater: (prev: T | null) => T): Promise<void> {
        await withLocalQueue(key, async () => {
          const prev = (await window.clubhouse.plugin.storageRead({ pluginId: `_agentconfig:${pluginId}`, scope: storageScope, key, projectPath: targetProjectPath })) as T | null;
          await window.clubhouse.plugin.storageWrite({ pluginId: `_agentconfig:${pluginId}`, scope: storageScope, key, value: updater(prev), projectPath: targetProjectPath });
        });
      },
      async delete(key: string): Promise<void> {
        await withLocalQueue(key, () =>
          window.clubhouse.plugin.storageDelete({ pluginId: `_agentconfig:${pluginId}`, scope: storageScope, key, projectPath: targetProjectPath }));
      },
      async list(): Promise<string[]> {
        return window.clubhouse.plugin.storageList({ pluginId: `_agentconfig:${pluginId}`, scope: storageScope, projectPath: targetProjectPath });
      },
    };
  }

  /** Adding permission rules is deprecated (#3245): said once per method, never applied. */
  const warned = new Set<string>();
  function warnPermissionRulesIgnored(method: string, count: number): void {
    if (warned.has(method)) return;
    warned.add(method);
    rendererLog(pluginDiagNamespace(pluginId), 'warn',
      `agentConfig.${method} is deprecated and does nothing: permission rules are each CLI's own, not project defaults. ${count} rule(s) ignored.`);
  }

  /** Check if plugin has elevated permission for sub-scope */
  function requirePermission(perm: PluginPermission): void {
    if (!hasPermission(manifest, perm)) {
      handlePermissionViolation(pluginId, perm, `agentConfig (requires '${perm}')`);
      throw new Error(`Plugin '${pluginId}' requires '${perm}' permission`);
    }
  }

  return {
    // ── Skills ──────────────────────────────────────────────────────
    async injectSkill(name: string, content: string, opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const safeName = `${pluginSkillPrefix}${name}`;
      await window.clubhouse.agentSettings.writeSourceSkillContent(projectPath, safeName, content);
      await storage.update<string[]>('injected-skills', (prev) => {
        const skills = prev ? [...prev] : [];
        if (!skills.includes(safeName)) skills.push(safeName);
        return skills;
      });
    },

    async removeSkill(name: string, opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const safeName = `${pluginSkillPrefix}${name}`;
      await window.clubhouse.agentSettings.deleteSourceSkill(projectPath, safeName);
      await storage.update<string[]>('injected-skills', (prev) => (prev ?? []).filter((s) => s !== safeName));
    },

    async listInjectedSkills(opts?: AgentConfigTargetOptions): Promise<string[]> {
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const skills = ((await storage.read('injected-skills')) as string[] | null) ?? [];
      return skills.map((s) => s.replace(pluginSkillPrefix, ''));
    },

    // ── Agent Templates ──────────────────────────────────────────────
    async injectAgentTemplate(name: string, content: string, opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const safeName = `${pluginTemplatePrefix}${name}`;
      await window.clubhouse.agentSettings.writeSourceAgentTemplateContent(projectPath, safeName, content);
      await storage.update<string[]>('injected-templates', (prev) => {
        const templates = prev ? [...prev] : [];
        if (!templates.includes(safeName)) templates.push(safeName);
        return templates;
      });
    },

    async removeAgentTemplate(name: string, opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const safeName = `${pluginTemplatePrefix}${name}`;
      await window.clubhouse.agentSettings.deleteSourceAgentTemplate(projectPath, safeName);
      await storage.update<string[]>('injected-templates', (prev) => (prev ?? []).filter((t) => t !== safeName));
    },

    async listInjectedAgentTemplates(opts?: AgentConfigTargetOptions): Promise<string[]> {
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const templates = ((await storage.read('injected-templates')) as string[] | null) ?? [];
      return templates.map((t) => t.replace(pluginTemplatePrefix, ''));
    },

    // ── Instructions ──────────────────────────────────────────────────
    // A Managed Agent part attributed to this plugin (#3245), no longer the project's
    // legacy defaults. Main also clears what this plugin had saved there.
    async appendInstructions(content: string, opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      await window.clubhouse.agentSettings.setPluginManagedParts(projectPath, pluginId, { instructions: content });
    },

    async removeInstructionAppend(opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      await window.clubhouse.agentSettings.setPluginManagedParts(projectPath, pluginId, { instructions: null });
    },

    async getInstructionAppend(opts?: AgentConfigTargetOptions): Promise<string | null> {
      const projectPath = resolveTarget(opts);
      const parts = await window.clubhouse.agentSettings.readPluginManagedParts(projectPath, pluginId);
      if (parts?.instructions != null) return parts.instructions;
      if (isRemoteProjectId(projectPath)) {
        const breakdown: ProjectConfigBreakdown = await window.clubhouse.agentSettings.getProjectConfigBreakdown(projectPath, [pluginId]);
        const block = breakdown.pluginInstructionBlocks.find(
          (item) => item.provenance.source === 'plugin' && item.provenance.pluginId === pluginId,
        );
        return block ? block.value : null;
      }
      // A block saved before #3245, until the plugin writes again or someone imports it.
      const defaults = await window.clubhouse.agentSettings.readProjectAgentDefaults(projectPath);
      const existing = defaults.instructions || '';
      const regex = new RegExp(
        `<!-- plugin:${pluginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:start -->\\n([\\s\\S]*?)\\n<!-- plugin:${pluginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:end -->`,
      );
      const match = existing.match(regex);
      return match ? match[1] : null;
    },

    // ── Permissions (elevated) ────────────────────────────────────────
    // Deprecated (#3245): permission rules are each CLI's own syntax, not something a
    // project hands every agent. Adding them does nothing and says so; removing and
    // reading still work on rules saved before.
    async addPermissionAllowRules(rules: string[], opts?: AgentConfigTargetOptions): Promise<void> {
      requirePermission('agent-config.permissions');
      resolveTarget(opts);
      warnPermissionRulesIgnored('addPermissionAllowRules', rules.length);
    },

    async addPermissionDenyRules(rules: string[], opts?: AgentConfigTargetOptions): Promise<void> {
      requirePermission('agent-config.permissions');
      resolveTarget(opts);
      warnPermissionRulesIgnored('addPermissionDenyRules', rules.length);
    },

    async removePermissionRules(opts?: AgentConfigTargetOptions): Promise<void> {
      requirePermission('agent-config.permissions');
      const projectPath = resolveTarget(opts);
      await window.clubhouse.agentSettings.updatePluginAgentDefaults(projectPath, pluginId, { allow: null, deny: null });
    },

    async getPermissionRules(opts?: AgentConfigTargetOptions): Promise<{ allow: string[]; deny: string[] }> {
      requirePermission('agent-config.permissions');
      const projectPath = resolveTarget(opts);
      if (isRemoteProjectId(projectPath)) {
        const breakdown: ProjectConfigBreakdown = await window.clubhouse.agentSettings.getProjectConfigBreakdown(projectPath, [pluginId]);
        return {
          allow: extractPluginPermissionRules(breakdown.allowRules.map((item) => item.value), pluginId),
          deny: extractPluginPermissionRules(breakdown.denyRules.map((item) => item.value), pluginId),
        };
      }
      const defaults = await window.clubhouse.agentSettings.readProjectAgentDefaults(projectPath);
      const existing = defaults.permissions || {};
      return {
        allow: extractPluginPermissionRules(existing.allow || [], pluginId),
        deny: extractPluginPermissionRules(existing.deny || [], pluginId),
      };
    },

    // ── MCP (elevated) ────────────────────────────────────────────────
    async injectMcpServers(servers: Record<string, unknown>, opts?: AgentConfigTargetOptions): Promise<void> {
      requirePermission('agent-config.mcp');
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      // Apply on host/project first so bookkeeping never diverges when the write is refused.
      const result = await window.clubhouse.agentSettings.setPluginManagedParts(projectPath, pluginId, { mcpServers: servers });
      for (const note of result?.notes ?? []) rendererLog(pluginDiagNamespace(pluginId), 'warn', note);
      await storage.write('injected-mcp', servers);
    },

    async removeMcpServers(opts?: AgentConfigTargetOptions): Promise<void> {
      requirePermission('agent-config.mcp');
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      await window.clubhouse.agentSettings.setPluginManagedParts(projectPath, pluginId, { mcpServers: null });
      await storage.delete('injected-mcp');
    },

    async getInjectedMcpServers(opts?: AgentConfigTargetOptions): Promise<Record<string, unknown>> {
      requirePermission('agent-config.mcp');
      const projectPath = resolveTarget(opts);
      const storage = storageFor(projectPath);
      const data = await storage.read('injected-mcp');
      return (data as Record<string, unknown>) || {};
    },

    // Agent templates from plugins had nowhere to show once the legacy
    // template UI went (#2901). Kept in the API as a no-op so plugins that
    // call it keep working.
    registerAgentTemplate() {
      return { dispose: () => {} };
    },

    async contributeWrapperPreset(preset: {
      binary: string;
      separator: string;
      orchestratorMap: Record<string, { subcommand: string }>;
      env?: Record<string, string>;
      mcpCatalog: Array<{ id: string; name: string; description: string }>;
      defaultMcps?: string[];
      refreshCommandId?: string;
      contributingPluginId?: string;
    }): Promise<void> {
      const remoteProjectId = (defaultProjectId && isRemoteProjectId(defaultProjectId))
        ? defaultProjectId
        : (ctx.projectPath && isRemoteProjectId(ctx.projectPath))
          ? ctx.projectPath
          : null;
      if (remoteProjectId) {
        const parsed = parseNamespacedId(remoteProjectId);
        if (!parsed) throw new Error(`Invalid remote project: ${remoteProjectId}`);
        const wrapper: LaunchWrapperConfig = {
          binary: preset.binary,
          separator: preset.separator,
          orchestratorMap: preset.orchestratorMap,
          ...(preset.env !== undefined ? { env: preset.env } : {}),
          ...(preset.refreshCommandId !== undefined ? { refreshCommandId: preset.refreshCommandId } : {}),
          contributingPluginId: preset.contributingPluginId ?? pluginId,
        };
        await window.clubhouse.annexClient.projectWriteLaunchWrapper(parsed.satelliteId, parsed.agentId, wrapper);
        await window.clubhouse.annexClient.projectWriteMcpCatalog(parsed.satelliteId, parsed.agentId, preset.mcpCatalog);
        if (preset.defaultMcps) {
          await window.clubhouse.annexClient.projectWriteDefaultMcps(parsed.satelliteId, parsed.agentId, preset.defaultMcps);
        }
        return;
      }
      const projectPath = ctx.projectPath;
      if (!projectPath) throw new Error('contributeWrapperPreset requires a project context');
      await window.clubhouse.project.writeLaunchWrapper(projectPath, {
        binary: preset.binary,
        separator: preset.separator,
        orchestratorMap: preset.orchestratorMap,
        env: preset.env,
        refreshCommandId: preset.refreshCommandId,
        contributingPluginId: preset.contributingPluginId ?? pluginId,
      });
      await window.clubhouse.project.writeMcpCatalog(projectPath, preset.mcpCatalog);
      if (preset.defaultMcps) {
        await window.clubhouse.project.writeDefaultMcps(projectPath, preset.defaultMcps);
      }
    },

    async removeWrapperPreset(opts?: AgentConfigTargetOptions): Promise<void> {
      const projectPath = resolveTarget(opts);
      if (isRemoteProjectId(projectPath)) {
        const parsed = parseNamespacedId(projectPath);
        if (!parsed) throw new Error(`Invalid remote project: ${projectPath}`);
        await window.clubhouse.annexClient.projectWriteLaunchWrapper(parsed.satelliteId, parsed.agentId, null);
        await window.clubhouse.annexClient.projectWriteMcpCatalog(parsed.satelliteId, parsed.agentId, []);
        await window.clubhouse.annexClient.projectWriteDefaultMcps(parsed.satelliteId, parsed.agentId, []);
        return;
      }
      await window.clubhouse.project.writeLaunchWrapper(projectPath, undefined);
      await window.clubhouse.project.writeMcpCatalog(projectPath, []);
      await window.clubhouse.project.writeDefaultMcps(projectPath, []);
      await window.clubhouse.project.writeWrapperCatalogSnapshot(projectPath, undefined);
    },
  };
}
