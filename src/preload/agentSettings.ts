import { request } from './request';
import { IPC } from '../shared/ipc-channels';
import type { ProjectAgentDefaults, ProjectAgentDefaultsPatch } from '../shared/types';
import type { PluginAgentDefaultsParts } from '../shared/plugin-agent-defaults';

export const agentSettings = {
  agentSettings: {
  readCliConfigScopes: request<[projectPath: string, agentId: string], import('../shared/cli-config-scopes').CliConfigScopes>(
    IPC.AGENT.READ_CLI_CONFIG_SCOPES, 2),
  /** The text of the instructions file the project's CLI reads in a folder; empty when there is none. */
  readInstructions: request<[worktreePath: string, projectPath?: string], string>(IPC.AGENT.READ_INSTRUCTIONS, 2),
  readMcpConfig: request<[worktreePath: string, projectPath?: string, agentId?: string]>(IPC.AGENT.READ_MCP_CONFIG, 3),
  // Project source skills and agent templates: only the plugin agentConfig API's inject and remove (#2901).
  writeSourceSkillContent: request<[projectPath: string, skillName: string, content: string]>(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, 3),
  deleteSourceSkill: request<[projectPath: string, skillName: string]>(IPC.AGENT.DELETE_SOURCE_SKILL, 2),
  writeSourceAgentTemplateContent: request<[projectPath: string, agentName: string, content: string]>(
    IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, 3),
  deleteSourceAgentTemplate: request<[projectPath: string, agentName: string]>(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE, 2),
  readProjectAgentDefaults: request<[projectPath: string], ProjectAgentDefaults>(IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, 1),
  /** The Default agent settings page's save: changed fields only, user parts merged with plugin parts (#3244). */
  saveProjectUserDefaults: request<[projectPath: string, patch: ProjectAgentDefaultsPatch], void>(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, 2),
  /** A plugin's parts of the project's defaults, changed in main's queue (#3262). */
  updatePluginAgentDefaults: request<[projectPath: string, pluginId: string, parts: PluginAgentDefaultsParts], void>(
    IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS, 3),
  /** A plugin's instructions and MCP servers as attributed Managed Agent parts (#3245): `null` removes, a missing key leaves alone. */
  setPluginManagedParts: request<
    [projectPath: string, pluginId: string, update: { instructions?: string | null; mcpServers?: Record<string, unknown> | null }],
    { notes: string[] }
  >(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS, 3),
  readPluginManagedParts: request<[projectPath: string, pluginId: string], { instructions: string | null; mcpServers: string[] }>(
    IPC.AGENT.READ_PLUGIN_MANAGED_PARTS, 2),
  getProjectConfigBreakdown: request<[projectPath: string, knownPluginIds: string[]]>(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN, 2),
  },
};
