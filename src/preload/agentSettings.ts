import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { ProjectAgentDefaultsPatch } from '../shared/types';
import type { PluginAgentDefaultsParts } from '../shared/plugin-agent-defaults';

export const agentSettings = {
  agentSettings: {
  readCliConfigScopes: (projectPath: string, agentId: string): Promise<import('../shared/cli-config-scopes').CliConfigScopes> =>
    ipcRenderer.invoke(IPC.AGENT.READ_CLI_CONFIG_SCOPES, projectPath, agentId),
  /** The text of the instructions file the project's CLI reads in a folder; empty when there is none. */
  readInstructions: (worktreePath: string, projectPath?: string): Promise<string> =>
    ipcRenderer.invoke(IPC.AGENT.READ_INSTRUCTIONS, worktreePath, projectPath),
  readMcpConfig: (worktreePath: string, projectPath?: string, agentId?: string) =>
    ipcRenderer.invoke(IPC.AGENT.READ_MCP_CONFIG, worktreePath, projectPath, agentId),
  // Project source skills and agent templates: only the plugin agentConfig API's inject and remove (#2901).
  writeSourceSkillContent: (projectPath: string, skillName: string, content: string) =>
    ipcRenderer.invoke(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, projectPath, skillName, content),
  deleteSourceSkill: (projectPath: string, skillName: string) =>
    ipcRenderer.invoke(IPC.AGENT.DELETE_SOURCE_SKILL, projectPath, skillName),
  writeSourceAgentTemplateContent: (projectPath: string, agentName: string, content: string) =>
    ipcRenderer.invoke(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, projectPath, agentName, content),
  deleteSourceAgentTemplate: (projectPath: string, agentName: string) =>
    ipcRenderer.invoke(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE, projectPath, agentName),
  readProjectAgentDefaults: (projectPath: string): Promise<{
    helperAuto?: 'off';
    instructions?: string;
    permissions?: { allow?: string[]; deny?: string[] };
    mcpJson?: string;
    freeAgentMode?: boolean;
    sourceControlProvider?: 'github' | 'azure-devops';
    buildCommand?: string;
    testCommand?: string;
    lintCommand?: string;
    mission?: string;
    persona?: string;
    commandPrefix?: string;
  }> =>
    ipcRenderer.invoke(IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, projectPath),
  /** The Default agent settings page's save: changed fields only, user parts merged with plugin parts (#3244). */
  saveProjectUserDefaults: (projectPath: string, patch: ProjectAgentDefaultsPatch): Promise<void> =>
    ipcRenderer.invoke(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, projectPath, patch),
  /** A plugin's parts of the project's defaults, changed in main's queue (#3262). */
  updatePluginAgentDefaults: (projectPath: string, pluginId: string, parts: PluginAgentDefaultsParts): Promise<void> =>
    ipcRenderer.invoke(IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS, projectPath, pluginId, parts),
  /** A plugin's instructions and MCP servers as attributed Managed Agent parts (#3245): `null` removes, a missing key leaves alone. */
  setPluginManagedParts: (projectPath: string, pluginId: string, update: { instructions?: string | null; mcpServers?: Record<string, unknown> | null }): Promise<{ notes: string[] }> =>
    ipcRenderer.invoke(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS, projectPath, pluginId, update),
  readPluginManagedParts: (projectPath: string, pluginId: string): Promise<{ instructions: string | null; mcpServers: string[] }> =>
    ipcRenderer.invoke(IPC.AGENT.READ_PLUGIN_MANAGED_PARTS, projectPath, pluginId),
  getProjectConfigBreakdown: (projectPath: string, knownPluginIds: string[]) =>
    ipcRenderer.invoke(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN, projectPath, knownPluginIds),
  removePluginInjectionItem: (projectPath: string, itemId: string, expectedValue?: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM, projectPath, itemId, expectedValue),
  },
};
