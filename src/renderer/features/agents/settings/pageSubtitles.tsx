import type { ReactNode } from 'react';
import type { AgentSettingsPage } from '../agentSettingsPages';

/** The line under each page's title. Instructions, Skills and MCP servers are a managed agent's pages. */
export function pageSubtitles({ agentName, isRunning }: {
  agentName: string;
  isRunning: boolean;
}): Partial<Record<AgentSettingsPage, ReactNode>> {
  const builderNote = isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when the next session starts</span> : null;
  return {
    general: `How ${agentName} looks and what it runs on`,
    instructions: <>In the order {agentName} reads them{builderNote}</>,
    skills: <>Copied into {agentName}'s folder at its next start{builderNote}</>,
    mcp: <>Sign-in comes from your environment{builderNote}</>,
    settings: <>Instructions don't grant access. These settings do.{isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when it restarts</span> : null}</>,
    helpers: `How ${agentName} starts, runs and deletes helper agents. The same switches are in its Orchestration card beside the chat.`,
    quick: `Defaults for desktop quick runs with ${agentName} as parent`,
    actions: `Actions that involve ${agentName}`,
    preview: `What ${agentName} gets at its next start`,
  };
}
