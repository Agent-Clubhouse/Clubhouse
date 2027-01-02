import type { ReactNode } from 'react';
import type { AgentSettingsPage } from '../agentSettingsPages';

/** The line under each page's title. Instructions and Skills are a managed agent's pages. */
export function pageSubtitles({ agentName, isRunning, isManaged }: {
  agentName: string;
  isRunning: boolean;
  isManaged: boolean;
}): Partial<Record<AgentSettingsPage, ReactNode>> {
  const builderNote = isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when the next session starts</span> : null;
  return {
    general: `How ${agentName} looks and what it runs on`,
    instructions: <>In the order {agentName} reads them{builderNote}</>,
    skills: <>Copied into {agentName}'s folder at its next start{builderNote}</>,
    mcp: isManaged ? <>Local shared servers and remote OAuth servers for {agentName}{builderNote}</> : `Built-in Clubhouse bridge and remote OAuth servers for ${agentName}`,
    settings: <>Instructions don't grant access. These settings do.{isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when it restarts</span> : null}</>,
    helpers: `How ${agentName} starts, runs and deletes helper agents. The same switches are in its Orchestration card beside the chat.`,
    quick: `Defaults for desktop quick runs with ${agentName} as parent`,
    actions: `Actions that involve ${agentName}`,
    preview: `What ${agentName} gets at its next start`,
  };
}
