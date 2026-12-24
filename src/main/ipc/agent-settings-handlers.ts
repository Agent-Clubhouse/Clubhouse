import { isDisposedAgent } from '../../shared/agent-helpers';
import { isProviderSkillName } from '../../shared/remote-agent-config-parity';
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
import { getProjectConfigBreakdown, saveProjectUserDefaults } from '../services/config-provenance-service';
import { stringArg, objectArg, arrayArg } from './validation';
import { handle } from './handle';
import { remoteDurableTarget, remoteProjectRef } from './remote-refs';

/** The conventions of the CLI that owns the MCP settings in this folder: the agent's own, as its next start resolves them. */
async function mcpConventions(worktreePath: string, projectPath?: string, agentId?: string) {
  if (!projectPath) {
    if (agentId) throw new Error('A project is required for agent MCP settings.');
    return undefined;
  }
  const agents = (await peekDurableConfigs(projectPath)).filter((a) => !isDisposedAgent(a));
  const matches = agents.filter((a) => path.resolve(a.worktreePath || projectPath) === path.resolve(worktreePath));
  const agent = agentId ? agents.find((a) => a.id === agentId) : matches.length === 1 ? matches[0] : undefined;
  if (agentId && (!agent || !matches.includes(agent))) throw new Error('Agent MCP settings do not match this project and worktree.');
  if (!agentId && matches.length > 1) throw new Error('This folder is shared by agents. Select an agent for MCP settings.');
  if (!agent && path.resolve(worktreePath) !== path.resolve(projectPath)) throw new Error('No agent in this project owns this MCP settings folder.');
  return (await resolveOrchestrator(projectPath, agent?.orchestrator)).conventions;
}

/** Changes a project's source skill or agent template where the project is. A remote project's name is checked before it's sent. */
async function changeSource(
  projectPath: string, name: string, invalidName: string,
  remotely: (host: typeof import('../services/annex-client').remotePluginAgentConfig, project: { machine: string; projectId: string }) => Promise<void>,
  locally: () => Promise<void>,
): Promise<void> {
  const remote = remoteProjectRef(projectPath);
  if (!remote) return locally();
  if (!isProviderSkillName(name)) throw new Error(invalidName);
  return remotely((await import('../services/annex-client')).remotePluginAgentConfig, remote);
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
    const remote = remoteDurableTarget(projectPath ?? '', agentId ?? '', worktreePath);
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

  handle(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, [stringArg(), stringArg(), stringArg({ minLength: 0 })], (projectPath, skillName, content) => changeSource(projectPath, skillName, 'Invalid skill name',
    (host, { machine, projectId }) => host.writeSourceSkillContent(machine, projectId, skillName, content),
    () => agentSettings.writeSourceSkillContent(projectPath, skillName, content)));

  handle(IPC.AGENT.DELETE_SOURCE_SKILL, [stringArg(), stringArg()], (projectPath, skillName) => changeSource(projectPath, skillName, 'Invalid skill name',
    (host, { machine, projectId }) => host.deleteSourceSkill(machine, projectId, skillName),
    () => agentSettings.deleteSourceSkill(projectPath, skillName)));

  handle(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, [stringArg(), stringArg(), stringArg({ minLength: 0 })], (projectPath, agentName, content) => changeSource(projectPath, agentName, 'Invalid template name',
    (host, { machine, projectId }) => host.writeSourceAgentTemplateContent(machine, projectId, agentName, content),
    () => agentSettings.writeSourceAgentTemplateContent(projectPath, agentName, content)));

  handle(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE, [stringArg(), stringArg()], (projectPath, agentName) => changeSource(projectPath, agentName, 'Invalid template name',
    (host, { machine, projectId }) => host.deleteSourceAgentTemplate(machine, projectId, agentName),
    () => agentSettings.deleteSourceAgentTemplate(projectPath, agentName)));

  // --- Project config breakdown with provenance ---

  handle(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN, [stringArg(), arrayArg(stringArg())], async (projectPath, knownPluginIds: string[]) => {
    const remote = remoteProjectRef(projectPath);
    if (remote) {
      return (await import('../services/annex-client')).remoteAgentSettings.getProjectConfigBreakdown(remote.machine, remote.projectId, knownPluginIds);
    }
    return getProjectConfigBreakdown(projectPath, knownPluginIds);
  });
}
