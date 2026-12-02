import { auditChanged, projectAuditTarget } from '../services/settings-audit';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { createLocalInstructionsEditor } from '../services/local-agent-instructions';
import { IPC } from '../../shared/ipc-channels';
import type { ProjectAgentDefaultsPatch } from '../../shared/types';
import { assertPluginAgentDefaultsParts, withPluginParts, type PluginAgentDefaultsParts } from '../../shared/plugin-agent-defaults';
import { isValidPluginId } from '../../shared/manifest-validator';
import type { PluginManagedPartsUpdate } from '../services/plugin-parts';
import * as agentSettings from '../services/agent-settings-service';
import { SettingsConventions } from '../services/agent-settings-service';
import { resolveOrchestrator } from '../services/agent-system';
import * as path from 'path';
import * as fs from 'fs';
import { getBaseDirPath } from '../services/base-dir';
import { withAgentTransition } from '../services/agent-transition';
import { peekDurableConfigs, getDurableConfig, peekCachedDurableConfig } from '../services/agent-config';
import { getProjectConfigBreakdown, removePluginInjectionItem, saveProjectUserDefaults } from '../services/config-provenance-service';
import { appLog } from '../services/log-service';
import { withValidatedArgs, stringArg, objectArg, arrayArg } from './validation';

/**
 * Resolve orchestrator conventions for a project path.
 * Returns undefined when no projectPath is provided (falls back to Claude Code defaults in service).
 */
async function getConventions(projectPath?: string): Promise<SettingsConventions | undefined> {
  if (!projectPath) return undefined;
  try {
    const provider = await resolveOrchestrator(projectPath);
    return provider.conventions;
  } catch (err) {
    appLog('core:agent-settings', 'warn', `Failed to resolve orchestrator conventions for ${projectPath}`, { meta: { error: err instanceof Error ? err.message : String(err) } });
    return undefined;
  }
}

/** Bind the existing skill folder to the selected agent, not the project default. */
async function withSkillTarget<T>(worktreePath: string, projectPath: string | undefined, agentId: string | undefined, mutate: boolean, action: (conventions: SettingsConventions | undefined) => Promise<T>): Promise<T> {
  const run = async () => {
    if (!agentId) return action(await getConventions(projectPath)); // Legacy project-scoped callers.
    if (!projectPath) throw new Error('A project is required for agent skills.');
    const agent = await getDurableConfig(projectPath, agentId);
    if (!agent || agent.creation || agent.disposedAt || path.resolve(agent.worktreePath || projectPath) !== path.resolve(worktreePath)) throw new Error('Agent skill target changed. Reload before continuing.');
    const provider = await resolveOrchestrator(projectPath, agent.orchestrator);
    return action(provider.conventions);
  };
  return mutate && agentId ? withAgentTransition(agentId, run) : run();
}

/** Agent MCP edits must resolve the same provider and folder as the next start. */
async function getMcpContext(worktreePath: string, projectPath?: string, agentId?: string) {
  if (!projectPath) {
    if (agentId) throw new Error('A project is required for agent MCP settings.');
    return { conventions: undefined, agentId: undefined as string | undefined, target: undefined as string | undefined };
  }
  const agents = await peekDurableConfigs(projectPath);
  const matches = agents.filter((a) => path.resolve(a.worktreePath || projectPath) === path.resolve(worktreePath));
  const agent = agentId ? agents.find((a) => a.id === agentId) : matches.length === 1 ? matches[0] : undefined;
  if (agentId && (!agent || !matches.includes(agent))) throw new Error('Agent MCP settings do not match this project and worktree.');
  if (!agentId && matches.length > 1) throw new Error('This folder is shared by agents. Select an agent for MCP settings.');
  if (!agent && path.resolve(worktreePath) !== path.resolve(projectPath)) throw new Error('No agent in this project owns this MCP settings folder.');
  const provider = await resolveOrchestrator(projectPath, agent?.orchestrator);
  return { conventions: provider.conventions, agentId: agent?.id,
    target: JSON.stringify([agent?.id, path.resolve(agent?.worktreePath || projectPath), provider.id, provider.conventions]) };
}

async function saveAgentMcp(worktreePath: string, content: string, projectPath?: string, agentId?: string) {
  const save = async (expected?: Awaited<ReturnType<typeof getMcpContext>>) => {
    const context = await getMcpContext(worktreePath, projectPath, agentId);
    if (expected && expected.target !== context.target) throw new Error('Agent MCP target changed. Reload before saving.');
    return agentSettings.writeMcpRawJson(worktreePath, content, context.conventions, async () => {
      const current = await getMcpContext(worktreePath, projectPath, context.agentId);
      if (current.target !== context.target) throw new Error('Agent MCP target changed. Reload before saving.');
    });
  };
  // Reserve before the first await when identity is supplied. Legacy callers
  // infer a unique identity first, then revalidate inside the same reservation.
  if (agentId) return withAgentTransition(agentId, () => save());
  const context = await getMcpContext(worktreePath, projectPath);
  return context.agentId ? withAgentTransition(context.agentId, () => save(context)) : save(context);
}

/** Passive scalar snapshot: missing/unregistered local metadata remains supported. */
function instructionsSelectionMetadata(projectPath: string | undefined, agentId: string | undefined) {
  if (!projectPath) return '';
  const record = (raw: unknown): Record<string, unknown> | undefined => raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  const read = (file: string, pick: (raw: unknown) => unknown) => {
    try { return pick(JSON.parse(fs.readFileSync(file, 'utf8'))); }
    catch (error) {
      // telemetry-exempt: preserve the local resolver's fallback, but witness its state.
      return { unreadable: (error as NodeJS.ErrnoException).code ?? 'invalid' };
    }
  };
  const fields = (agent: unknown) => {
    const row = record(agent);
    return [row?.id, row?.createdAt, row?.orchestrator, row?.worktreePath, row?.creation, row?.disposedAt];
  };
  return JSON.stringify([
    agentId && fields(peekCachedDurableConfig(projectPath, agentId)),
    agentId && read(path.join(projectPath, '.clubhouse', 'agents.json'), raw => fields(Array.isArray(raw) ? raw.find(agent => record(agent)?.id === agentId) : undefined)),
    read(path.join(projectPath, '.clubhouse', 'settings.json'), raw => record(raw)?.orchestrator),
    read(path.join(getBaseDirPath(), 'projects.json'), raw => {
      const projects = record(raw)?.projects;
      return Array.isArray(projects) ? record(projects.find(project => record(project)?.path === projectPath))?.orchestrator : undefined;
    }),
  ]);
}

/** Resolve only the original local selection; no resolved target path is accepted from IPC. */
async function selectedInstructions(worktreePath: string, projectPath?: string, agentId?: string) {
  if (agentId && !projectPath) throw new Error('A project is required for agent instructions.');
  const agent = agentId ? await getDurableConfig(projectPath!, agentId) : undefined;
  const provider = projectPath ? (agent?.orchestrator === undefined
    ? await resolveOrchestrator(projectPath) : await resolveOrchestrator(projectPath, agent.orchestrator)) : undefined;
  const file = provider ? provider.instructionsPathOf?.(worktreePath) : path.join(worktreePath, 'CLAUDE.md');
  if (!file) throw new Error('Instructions are unavailable for this provider.');
  const admitted = instructionsSelectionMetadata(projectPath, agentId);
  return { file, root: worktreePath, current: () => {
    if (instructionsSelectionMetadata(projectPath, agentId) !== admitted) throw new Error('local_instructions_stale');
  }, key: JSON.stringify([projectPath, agentId, worktreePath, provider?.id,
    agent?.id, agent?.createdAt, agent?.orchestrator, agent?.worktreePath, agent?.creation, agent?.disposedAt]) };
}

export function registerAgentSettingsHandlers(): void {
  const instructions = createLocalInstructionsEditor();
  const documents = new WeakMap<object, Map<string, object>>();
  const documentOwner = (event: IpcMainInvokeEvent) => {
    if (!event.senderFrame || event.sender.isDestroyed()) throw new Error('Instructions document retired.');
    let owners = documents.get(event.sender);
    if (!owners) {
      owners = new Map(); documents.set(event.sender, owners);
      const retire = () => owners!.clear();
      event.sender.on('did-start-navigation', retire);
      event.sender.once('destroyed', retire);
    }
    const key = `${event.senderFrame.processId}:${event.senderFrame.routingId}`;
    if (!owners.has(key)) owners.set(key, {});
    return owners.get(key)!;
  };
  ipcMain.handle(IPC.AGENT.READ_INSTRUCTIONS, withValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (event, worktreePath, projectPath, agentId) => {
      const owner = documentOwner(event);
      const resolve = async () => {
        if (documentOwner(event) !== owner) throw new Error('Instructions document retired.');
        const selection = await selectedInstructions(worktreePath, projectPath, agentId);
        const current = selection.current;
        return { ...selection, current: () => {
          if (documentOwner(event) !== owner) throw new Error('Instructions document retired.');
          current();
        } };
      };
      return instructions.read(owner, resolve,
        run => agentId ? withAgentTransition(agentId, run) : run(),
        () => auditChanged('agent', 'agent.instructions', projectAuditTarget(worktreePath)));
    },
  ));
  ipcMain.handle(IPC.AGENT.SAVE_INSTRUCTIONS, withValidatedArgs(
    [stringArg(), stringArg({ minLength: 0 })],
    async (event, token, content) => instructions.save(documentOwner(event), token, content),
  ));

  ipcMain.handle(IPC.AGENT.READ_MCP_CONFIG, withValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return agentSettings.readMcpConfig(worktreePath, (await getMcpContext(worktreePath, projectPath, agentId)).conventions);
    },
  ));

  ipcMain.handle(IPC.AGENT.LIST_SKILLS, withValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, false, (conventions) => agentSettings.listSkills(worktreePath, conventions));
    },
  ));

  ipcMain.handle(IPC.AGENT.READ_PERMISSIONS, withValidatedArgs(
    [stringArg(), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath) => {
      return agentSettings.readPermissions(worktreePath, await getConventions(projectPath));
    },
  ));

  ipcMain.handle(IPC.AGENT.SAVE_PERMISSIONS, withValidatedArgs(
    [stringArg(), objectArg<{ allow?: string[]; deny?: string[] }>(), stringArg({ optional: true })],
    async (_event, worktreePath, permissions, projectPath) => {
      await auditChanged('agent', 'agent.permissions', projectAuditTarget(worktreePath));
      await agentSettings.writePermissions(worktreePath, permissions, await getConventions(projectPath));
    },
  ));

  // --- Skill content CRUD ---

  ipcMain.handle(IPC.AGENT.READ_SKILL_CONTENT, withValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, skillName, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, false, (conventions) => agentSettings.readSkillContent(worktreePath, skillName, conventions));
    },
  ));

  ipcMain.handle(IPC.AGENT.WRITE_SKILL_CONTENT, withValidatedArgs(
    [stringArg(), stringArg(), stringArg({ minLength: 0 }), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, skillName, content, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, true, (conventions) => agentSettings.writeSkillContent(worktreePath, skillName, content, conventions));
    },
  ));

  ipcMain.handle(IPC.AGENT.DELETE_SKILL, withValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, skillName, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, true, (conventions) => agentSettings.deleteSkill(worktreePath, skillName, conventions));
    },
  ));

  // --- MCP raw JSON ---

  ipcMain.handle(IPC.AGENT.READ_MCP_RAW_JSON, withValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return agentSettings.readMcpRawJson(worktreePath, (await getMcpContext(worktreePath, projectPath, agentId)).conventions);
    },
  ));

  ipcMain.handle(IPC.AGENT.GET_MCP_SHADOW_WARNING, withValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return agentSettings.getMcpShadowWarning(worktreePath, (await getMcpContext(worktreePath, projectPath, agentId)).conventions);
    },
  ));

  ipcMain.handle(IPC.AGENT.WRITE_MCP_RAW_JSON, withValidatedArgs(
    [stringArg(), stringArg({ minLength: 0 }), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, content, projectPath, agentId) => {
      return saveAgentMcp(worktreePath, content, projectPath, agentId);
    },
  ));

  // --- Project-level agent defaults ---

  ipcMain.handle(IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, withValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      return agentSettings.readProjectAgentDefaults(projectPath);
    },
  ));

  // No whole-object write (#3262): the page saves changed fields, plugins their own parts.

  ipcMain.handle(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, withValidatedArgs(
    [stringArg(), objectArg<ProjectAgentDefaultsPatch>()],
    async (_event, projectPath, patch) => {
      await saveProjectUserDefaults(projectPath, patch);
    },
  ));

  // The plugin agentConfig API's writes (#3262): only that plugin's parts, in the defaults queue.
  ipcMain.handle(IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS, withValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<PluginAgentDefaultsParts>()],
    async (_event, projectPath, pluginId, parts) => {
      // The id goes into tags, block markers and MCP name prefixes, so it must be a manifest id.
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      assertPluginAgentDefaultsParts(parts);
      await agentSettings.updateProjectAgentDefaults(projectPath, (current) => withPluginParts(current, pluginId, parts));
    },
  ));

  // The plugin agentConfig API's instructions and MCP servers, as attributed parts (#3245).
  ipcMain.handle(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS, withValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<PluginManagedPartsUpdate>()],
    async (_event, projectPath, pluginId, update) => {
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      assertPluginAgentDefaultsParts(update);
      if ('allow' in update || 'deny' in update) throw new Error('Permission rules aren\'t parts.');
      const { setPluginManagedParts } = await import('../services/plugin-parts');
      return setPluginManagedParts(projectPath, pluginId, update);
    },
  ));

  ipcMain.handle(IPC.AGENT.READ_PLUGIN_MANAGED_PARTS, withValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 })],
    async (_event, projectPath, pluginId) => {
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      const { readPluginManagedParts } = await import('../services/plugin-parts');
      return readPluginManagedParts(projectPath, pluginId);
    },
  ));

  // --- Project source skills and agent templates: the plugin agentConfig API's inject and remove (#2901) ---

  ipcMain.handle(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, withValidatedArgs(
    [stringArg(), stringArg(), stringArg({ minLength: 0 })],
    async (_event, projectPath, skillName, content) => {
      await agentSettings.writeSourceSkillContent(projectPath, skillName, content);
    },
  ));

  ipcMain.handle(IPC.AGENT.DELETE_SOURCE_SKILL, withValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, skillName) => {
      await agentSettings.deleteSourceSkill(projectPath, skillName);
    },
  ));

  ipcMain.handle(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, withValidatedArgs(
    [stringArg(), stringArg(), stringArg({ minLength: 0 })],
    async (_event, projectPath, agentName, content) => {
      await agentSettings.writeSourceAgentTemplateContent(projectPath, agentName, content);
    },
  ));

  ipcMain.handle(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE, withValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentName) => {
      await agentSettings.deleteSourceAgentTemplate(projectPath, agentName);
    },
  ));

  // --- Project config breakdown with provenance ---

  ipcMain.handle(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN, withValidatedArgs(
    [stringArg(), arrayArg(stringArg())],
    async (_event, projectPath: string, knownPluginIds: string[]) => {
      return getProjectConfigBreakdown(projectPath, knownPluginIds);
    },
  ));

  ipcMain.handle(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM, withValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath: string, itemId: string) => {
      return removePluginInjectionItem(projectPath, itemId);
    },
  ));
}
