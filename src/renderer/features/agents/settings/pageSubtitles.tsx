import type { ReactNode } from 'react';
import type { AgentSettingsPage } from '../agentSettingsPages';

/** The line under each page's title in the new chrome. */
export function pageSubtitles({ agentName, isRunning, managed, instructionsFile, permissionsFile }: {
  agentName: string;
  isRunning: boolean;
  /** The builder holds the instructions, skills and MCP pages. */
  managed: boolean;
  instructionsFile: string;
  permissionsFile: string;
}): Record<AgentSettingsPage, ReactNode> {
  const sub: Record<AgentSettingsPage, ReactNode> = {
    general: `How ${agentName} looks and what it runs on`,
    instructions: <><span className="font-mono">{instructionsFile}</span> in the agent worktree</>,
    skills: undefined,
    mcp: undefined,
    permissions: <span className="font-mono">{permissionsFile}</span>,
    settings: <>Instructions don't grant access. These settings do.{isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when it restarts</span> : null}</>,
    grants: undefined,
    helpers: `How ${agentName} starts, runs and deletes helper agents. The same switches are in its Orchestration card beside the chat.`,
    quick: `Defaults for desktop quick runs with ${agentName} as parent`,
    actions: `Actions that involve ${agentName}`,
    preview: `What ${agentName} gets at its next start`,
  };
  if (managed) {
    const builderNote = isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when the next session starts</span> : null;
    sub.instructions = <>In the order {agentName} reads them{builderNote}</>;
    sub.skills = <>Copied into {agentName}'s folder at its next start{builderNote}</>;
    sub.mcp = <>Sign-in comes from your environment{builderNote}</>;
  }
  return sub;
}
