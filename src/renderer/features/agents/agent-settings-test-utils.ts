/** What the local agent settings tests share: stores, the fake bridge and an agent to show (#4352). */
import { vi } from 'vitest';
import type { Agent, DurableAgentConfig, DurableConfigUpdates } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { applyUpdates } from './details/useDurableConfig';

export const MODEL_OPTION_LIST = [
  { id: 'default', label: 'Default' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
];

export const defaultAgent: Agent = {
  id: 'agent-1',
  projectId: 'proj-1',
  name: 'bold-falcon',
  kind: 'durable',
  status: 'sleeping',
  color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon',
};

const claudeCode = {
  id: 'claude-code',
  displayName: 'Claude Code',
  shortName: 'CC',
  capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
  conventions: {
    configDir: '.claude',
    localInstructionsFile: 'CLAUDE.md',
    legacyInstructionsFile: 'CLAUDE.md',
    mcpConfigFile: '.mcp.json',
    skillsDir: 'skills',
    agentTemplatesDir: 'agents',
    localSettingsFile: 'settings.local.json',
  },
};

const githubCopilot = {
  id: 'github-copilot',
  displayName: 'GitHub Copilot',
  shortName: 'GHCP',
  capabilities: { headless: false, structuredOutput: false, hooks: false, sessionResume: false, permissions: false },
  conventions: {
    configDir: '.github',
    localInstructionsFile: '.github/copilot-instructions.md',
    legacyInstructionsFile: '.github/copilot-instructions.md',
    mcpConfigFile: 'mcp.json',
    skillsDir: 'skills',
    agentTemplatesDir: 'agents',
    localSettingsFile: 'settings.json',
  },
};

/** One project, one sleeping agent and Claude Code as the only CLI. */
export function resetStores() {
  useAgentStore.setState({
    agents: { 'agent-1': defaultAgent },
    activeAgentId: 'agent-1',
    agentSettingsOpenFor: 'agent-1',
    agentIcons: {},
    closeAgentSettings: vi.fn(),
    updateAgent: vi.fn(),
    pickAgentIcon: vi.fn().mockResolvedValue(null),
    saveAgentIcon: vi.fn(),
    removeAgentIcon: vi.fn(),
  });
  useProjectStore.setState({
    projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }],
    activeProjectId: 'proj-1',
  });
  useOrchestratorStore.setState({
    availability: {},
    enabled: ['claude-code'],
    allOrchestrators: [claudeCode],
  });
}

/** Two enabled CLIs, so the settings offer a choice between them. */
export function enableTwoClis() {
  useOrchestratorStore.setState({
    enabled: ['claude-code', 'github-copilot'],
    allOrchestrators: [claudeCode, githubCopilot],
  });
}

/** The bridge calls local agent settings make, answering as for an agent with nothing set. */
export function installSettingsBridge() {
  window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  window.clubhouse.agent.checkOrchestrator = vi.fn().mockResolvedValue({ available: true });
  window.clubhouse.agentSettings.readInstructions = vi.fn().mockResolvedValue({ text: 'Agent instructions', token: 'a'.repeat(64) });
  window.clubhouse.agentSettings.saveInstructions = vi.fn(async (_token: string, text: string) => ({ status: 'saved' as const, view: { text, token: 'b'.repeat(64) } }));
  // A save is read back, so the fake keeps what was written (#4352).
  let rules: { allow?: string[]; deny?: string[] } = { allow: ['Read(**)'] };
  window.clubhouse.agentSettings.readPermissions = vi.fn(async () => rules);
  window.clubhouse.agentSettings.savePermissions = vi.fn(async (_path: string, written: typeof rules) => { rules = written; });
  window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({});
  window.clubhouse.agent.updateDurableConfig = vi.fn().mockResolvedValue(undefined);
  window.clubhouse.agent.getModelOptions = vi.fn().mockResolvedValue(MODEL_OPTION_LIST);
  window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue({ configurable: false, state: 'unsupported', label: 'Context', reason: 'No context setting.' });
}

/** A durable config that keeps what is written to it, for saves that are read back. */
export function keepDurableConfig(initial: Record<string, unknown> = {}) {
  let saved = { id: defaultAgent.id, ...initial } as unknown as DurableAgentConfig;
  const read = vi.fn(async () => ({ ...saved }));
  const write = vi.fn(async (_path: string, _id: string, updates: DurableConfigUpdates) => { saved = applyUpdates(saved, updates); });
  window.clubhouse.agent.getDurableConfig = read;
  window.clubhouse.agent.updateDurableConfig = write;
  return {
    read,
    write,
    /** Changes what is saved from outside the settings. */
    change: (updates: DurableConfigUpdates) => { saved = applyUpdates(saved, updates); },
  };
}
