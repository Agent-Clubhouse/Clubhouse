import { addressFromNamespacedId } from '../../shared/agent-address';
import { isProviderSkillName, isSafeRemoteConfigId, isValidRemoteRemovalExpectedValue, isValidRemoteRemovalItemId } from '../../shared/remote-agent-config-parity';
import { IPC } from '../../shared/ipc-channels';
import type { ProjectAgentDefaultsPatch } from '../../shared/types';
import { assertPluginAgentDefaultsParts, withPluginParts, type PluginAgentDefaultsParts } from '../../shared/plugin-agent-defaults';
import { isValidPluginId } from '../../shared/manifest-validator';
import type { PluginManagedPartsUpdate } from '../services/plugin-parts';
import * as agentSettings from '../services/agent-settings-service';
import { resolveOrchestrator } from '../services/agent-system';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { peekDurableConfigs } from '../services/agent-config';
import { getProjectConfigBreakdown, removePluginInjectionItem, saveProjectUserDefaults } from '../services/config-provenance-service';
import { stringArg, objectArg, arrayArg } from './validation';
import { handle } from './handle';

/** Resolve a remote project reference (`remote||machine||projectId`), or null when local. */
function remoteProjectRef(projectRef: string): { machine: string; projectId: string } | null {
  if (!projectRef.startsWith('remote||')) return null;
  const parsed = addressFromNamespacedId(projectRef);
  if (!parsed?.machine || parsed.machine.length > 256 || !isSafeRemoteConfigId(parsed.agentId)) {
    throw new Error('Invalid remote project');
  }
  return { machine: parsed.machine, projectId: parsed.agentId };
}

/** Resolve a remote agent target from `(worktreePath, projectPath?, agentId?)`, or null when all are local. */
function remoteAgentRef(
  worktreePath: string,
  projectPath?: string,
  agentId?: string,
): { machine: string; projectId: string; agentId: string } | null {
  const anyRemote = worktreePath.startsWith('remote||')
    || (projectPath?.startsWith('remote||') ?? false)
    || (agentId?.startsWith('remote||') ?? false);
  if (!anyRemote) return null;
  if (!projectPath || !agentId || !projectPath.startsWith('remote||') || !agentId.startsWith('remote||')) {
    throw new Error('Invalid remote agent');
  }
  const project = addressFromNamespacedId(projectPath);
  const agent = addressFromNamespacedId(agentId);
  if (
    !project?.machine || !agent?.machine
    || project.machine !== agent.machine
    || project.machine.length > 256
    || !isSafeRemoteConfigId(project.agentId)
    || !isSafeRemoteConfigId(agent.agentId)
  ) {
    throw new Error('Invalid remote agent');
  }
  if (worktreePath.startsWith('remote||')) {
    const wt = addressFromNamespacedId(worktreePath);
    if (!wt?.machine || wt.machine !== project.machine) throw new Error('Invalid remote agent');
  }
  return { machine: project.machine, projectId: project.agentId, agentId: agent.agentId };
}

/** The conventions of the CLI that owns the MCP settings in this folder: the agent's own, as its next start resolves them. */
async function mcpConventions(worktreePath: string, projectPath?: string, agentId?: string) {
  if (!projectPath) {
    if (agentId) throw new Error('A project is required for agent MCP settings.');
    return undefined;
  }
  const agents = await peekDurableConfigs(projectPath);
  const matches = agents.filter((a) => path.resolve(a.worktreePath || projectPath) === path.resolve(worktreePath));
  const agent = agentId ? agents.find((a) => a.id === agentId) : matches.length === 1 ? matches[0] : undefined;
  if (agentId && (!agent || !matches.includes(agent))) throw new Error('Agent MCP settings do not match this project and worktree.');
  if (!agentId && matches.length > 1) throw new Error('This folder is shared by agents. Select an agent for MCP settings.');
  if (!agent && path.resolve(worktreePath) !== path.resolve(projectPath)) throw new Error('No agent in this project owns this MCP settings folder.');
  return (await resolveOrchestrator(projectPath, agent?.orchestrator)).conventions;
}

/** The text of the instructions file the project's CLI reads in this folder; empty when there is none. */
async function readInstructions(folder: string, projectPath?: string): Promise<string> {
  const file = projectPath ? (await resolveOrchestrator(projectPath)).instructionsPathOf?.(folder) : path.join(folder, 'CLAUDE.md');
  if (!file) throw new Error('Instructions are unavailable for this provider.');
  try {
    // Reading a pipe would never end.
    if (!(await fsp.stat(file)).isFile()) throw new Error('The instructions aren\'t a file.');
    return await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

export function registerAgentSettingsHandlers(): void {
  handle(IPC.AGENT.READ_INSTRUCTIONS, [stringArg(), stringArg({ optional: true })], readInstructions);

  handle(IPC.AGENT.READ_MCP_CONFIG, [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })], async (worktreePath, projectPath, agentId) => {
    const remote = remoteAgentRef(worktreePath, projectPath, agentId);
    if (remote) {
      return (await import('../services/annex-client')).remoteAgentSettings.readMcpConfig(remote.machine, remote.projectId, remote.agentId);
    }
    return agentSettings.readMcpConfig(worktreePath, await mcpConventions(worktreePath, projectPath, agentId));
  });

  // --- Project-level agent defaults ---

  handle(IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, [stringArg()], agentSettings.readProjectAgentDefaults);

  // No whole-object write (#3262): the page saves changed fields, plugins their own parts.

  handle(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, [stringArg(), objectArg<ProjectAgentDefaultsPatch>()], async (projectPath, patch) => {
    await saveProjectUserDefaults(projectPath, patch);
  });

  // The plugin agentConfig API's writes (#3262): only that plugin's parts, in the defaults queue.
  handle(IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS,
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<PluginAgentDefaultsParts>()],
    async (projectPath, pluginId, parts) => {
      // The id goes into tags, block markers and MCP name prefixes, so it must be a manifest id.
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      assertPluginAgentDefaultsParts(parts);
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remotePluginAgentConfig.updatePluginAgentDefaults(remote.machine, remote.projectId, pluginId, parts);
      }
      await agentSettings.updateProjectAgentDefaults(projectPath, (current) => withPluginParts(current, pluginId, parts));
    });

  // The plugin agentConfig API's instructions and MCP servers, as attributed parts (#3245).
  handle(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS,
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<PluginManagedPartsUpdate>()],
    async (projectPath, pluginId, update) => {
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      assertPluginAgentDefaultsParts(update);
      if ('allow' in update || 'deny' in update) throw new Error('Permission rules aren\'t parts.');
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remotePluginAgentConfig.setPluginManagedParts(remote.machine, remote.projectId, pluginId, update);
      }
      const { setPluginManagedParts } = await import('../services/plugin-parts');
      return setPluginManagedParts(projectPath, pluginId, update);
    });

  handle(IPC.AGENT.READ_PLUGIN_MANAGED_PARTS, [stringArg(), stringArg({ maxLength: 128 })], async (projectPath, pluginId) => {
    if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      return (await import('../services/annex-client')).remotePluginAgentConfig.readPluginManagedParts(remote.machine, remote.projectId, pluginId);
    }
    const { readPluginManagedParts } = await import('../services/plugin-parts');
    return readPluginManagedParts(projectPath, pluginId);
  });

  // --- Project source skills and agent templates: the plugin agentConfig API's inject and remove (#2901) ---

  handle(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, [stringArg(), stringArg(), stringArg({ minLength: 0 })], async (projectPath, skillName, content) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
      return (await import('../services/annex-client')).remotePluginAgentConfig.writeSourceSkillContent(remote.machine, remote.projectId, skillName, content);
    }
    await agentSettings.writeSourceSkillContent(projectPath, skillName, content);
  });

  handle(IPC.AGENT.DELETE_SOURCE_SKILL, [stringArg(), stringArg()], async (projectPath, skillName) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
      return (await import('../services/annex-client')).remotePluginAgentConfig.deleteSourceSkill(remote.machine, remote.projectId, skillName);
    }
    await agentSettings.deleteSourceSkill(projectPath, skillName);
  });

  handle(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, [stringArg(), stringArg(), stringArg({ minLength: 0 })], async (projectPath, agentName, content) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
      return (await import('../services/annex-client')).remotePluginAgentConfig.writeSourceAgentTemplateContent(remote.machine, remote.projectId, agentName, content);
    }
    await agentSettings.writeSourceAgentTemplateContent(projectPath, agentName, content);
  });

  handle(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE, [stringArg(), stringArg()], async (projectPath, agentName) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
      return (await import('../services/annex-client')).remotePluginAgentConfig.deleteSourceAgentTemplate(remote.machine, remote.projectId, agentName);
    }
    await agentSettings.deleteSourceAgentTemplate(projectPath, agentName);
  });

  // --- Project config breakdown with provenance ---

  handle(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN, [stringArg(), arrayArg(stringArg())], async (projectPath, knownPluginIds: string[]) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      return (await import('../services/annex-client')).remoteAgentSettings.getProjectConfigBreakdown(remote.machine, remote.projectId, knownPluginIds);
    }
    return getProjectConfigBreakdown(projectPath, knownPluginIds);
  });

  handle(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM, [stringArg(), stringArg(), stringArg({ optional: true })], async (projectPath, itemId, expectedValue) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      if (!isValidRemoteRemovalItemId(itemId)) throw new Error('Invalid item id');
      if (!isValidRemoteRemovalExpectedValue(expectedValue)) throw new Error('Invalid expected item value');
      return (await import('../services/annex-client')).remoteAgentSettings.removePluginInjectionItem(
        remote.machine,
        remote.projectId,
        itemId,
        expectedValue,
      );
    }
    return removePluginInjectionItem(projectPath, itemId, expectedValue !== undefined ? { expectedValue } : undefined);
  });
}
