/**
 * Codex helpers' tool-access note (#3781). In Codex 0.166 the shell
 * (`tools.exec_command`) and every Clubhouse MCP tool (`tools.mcp__clubhouse__*`,
 * message_parent included) sit inside the single `exec` tool. Some models missed
 * that and gave up saying they had no shell. Codex also shows its own
 * collaboration tools (send_message to /root, spawn_agent and so on), and no
 * supported 0.166 setting removes them, so a helper that reports with them
 * reaches no one.
 *
 * Added after a Codex helper's blocks only. Other CLIs and agents that aren't
 * helpers don't get it. It isn't a library block: the built-in blocks are
 * generated from the builder export, and this note depends on the CLI, which
 * a block can't.
 */
import type { DurableAgentConfig } from '../../../shared/types';

const CODEX_PROVIDER_ID = 'codex-cli';

export const CODEX_HELPER_TOOLS_NOTE = `## Your tools in Codex

- Your shell is \`tools.exec_command\`. Clubhouse's tools are \`tools.mcp__clubhouse__*\`, including \`tools.mcp__clubhouse__message_parent\`. Call them all from inside the \`exec\` tool. You do have a shell: look inside \`exec\` before you decide a tool is missing.
- Report to the agent that started you only with \`message_parent\`. Never use Codex's own collaboration tools (\`send_message\` to /root, \`spawn_agent\`, \`followup_task\`, \`wait_agent\`, \`list_agents\`, \`interrupt_agent\`): they don't reach Clubhouse, so nobody gets what you send with them.`;

/** True for a helper that runs on Codex. `providerId` is the CLI it starts on; when unknown, its saved CLI. */
export function getsCodexHelperNote(agent: Pick<DurableAgentConfig, 'parentAgentId' | 'orchestrator'>, providerId?: string): boolean {
  return !!agent.parentAgentId && (providerId ?? agent.orchestrator) === CODEX_PROVIDER_ID;
}

/** The rendered instructions with the note added at the end for a Codex helper, and unchanged for any other agent. */
export function withCodexHelperNote(text: string, agent: Pick<DurableAgentConfig, 'parentAgentId' | 'orchestrator'>, providerId?: string): string {
  if (!getsCodexHelperNote(agent, providerId)) return text;
  const body = text.replace(/\n+$/, '');
  // Ends the way the text did, so a file's last line keeps its newline (or lack of one).
  const end = text.endsWith('\n') ? '\n' : '';
  return body ? `${body}\n\n${CODEX_HELPER_TOOLS_NOTE}${end}` : `${CODEX_HELPER_TOOLS_NOTE}${end}`;
}
