/**
 * What each provider's headless command does that a one-shot chat run
 * (main/services/agent-runtime/chat-one-shot.ts) can't yet, read from source for #5455. A provider moves
 * off headless only once its list is settled (#5456).
 *
 * Sources: each provider's `buildHeadlessCommand` in main/orchestrators and its
 * event normalizer, against its chat driver (main/chat/claude,
 * codex-chat-driver.ts, main/chat/copilot, main/chat/antigravity on main/chat/acp).
 */

import type { BuiltinProviderId } from './descriptors';

export type HeadlessToChatGapArea =
  | 'tool_rules' | 'system_prompt' | 'model_effort' | 'mcp' | 'permissions'
  | 'exit_status' | 'usage' | 'session';

export interface HeadlessToChatGap {
  area: HeadlessToChatGapArea;
  /** What the headless run does today. */
  headless: string;
  /** What the one-shot chat run does instead. */
  chat: string;
}

export const HEADLESS_TO_CHAT_PROVIDER_GAPS: Readonly<Record<BuiltinProviderId, readonly HeadlessToChatGap[]>> = {
  'claude-code': [
    {
      area: 'session',
      headless: 'Passes --no-session-persistence when asked, so quick runs leave no session behind.',
      chat: 'The transports have no such option: every run is saved as a resumable Claude session.',
    },
    {
      area: 'session',
      headless: 'Resumes the latest session with --continue when no id is given.',
      chat: 'Resumes only by session id.',
    },
    {
      area: 'exit_status',
      headless: 'Finishes when the process closes, with its own exit code. An exit 0 without a result counts as completed.',
      chat: 'Finishes at the first turn end, with a code derived from the outcome. An exit before the turn ends is always failed.',
    },
    {
      area: 'usage',
      headless: 'Sums each assistant message\'s usage, subagent messages included.',
      chat: 'Reports the result\'s own usage. The Agent SDK documents it as the main loop only, so runs with subagents can show fewer tokens. Cache figures the CLI leaves out read as 0, not absent.',
    },
    {
      area: 'usage',
      headless: 'A run that dies before its result still reports the messages it had seen.',
      chat: 'Reports no usage: the driver has token figures only from the result.',
    },
    {
      area: 'permissions',
      headless: 'Has no permission prompt tool, so AskUserQuestion has nowhere to go.',
      chat: 'AskUserQuestion reaches the host and is answered with no answers, because the driver contract has no decline.',
    },
  ],
  'codex-cli': [
    {
      area: 'system_prompt',
      headless: 'Puts the system prompt ahead of the mission in the user prompt.',
      chat: 'Sends it as developerInstructions, which the model weighs differently.',
    },
    {
      area: 'session',
      headless: '`exec resume --last` resumes the latest thread when no id is given.',
      chat: 'Resumes only by thread id.',
    },
    {
      area: 'permissions',
      headless: 'A resumed run below Full access gets no sandbox flag, because `exec resume` has none.',
      chat: 'Always sends an approval policy and sandbox, resumed or not: stricter, not the same.',
    },
    {
      area: 'mcp',
      headless: 'Takes MCP servers as -c launch flags from buildMcpArgs.',
      chat: 'Takes them as thread config from mcpServers, so the caller must pass the same servers there.',
    },
    {
      area: 'exit_status',
      headless: 'Reports the exit code of `codex exec`.',
      chat: 'The app-server outlives the turn, so the code is derived from the turn status unless the server exits.',
    },
  ],
  'copilot-cli': [
    {
      area: 'permissions',
      headless: 'Always runs with --allow-all --autopilot, whatever level was asked for.',
      chat: 'Has no Auto level and no autopilot. full_access approves every tool and auto_edit approves writes; any other request is denied, as is one a managed policy wants a person for. And the session runs in interactive mode, so it can end its turn where autopilot would go on.',
    },
    {
      area: 'system_prompt',
      headless: 'Puts the system prompt ahead of the mission in the user prompt.',
      chat: 'The same text, sent by the runtime as a first block, because the driver reports no native system prompt.',
    },
    {
      area: 'session',
      headless: '--continue resumes the latest session.',
      chat: 'Resumes only by session id.',
    },
    {
      area: 'exit_status',
      headless: 'Reports the exit code of `copilot -p`. Its JSON has no event normalizer, so no result, summary or tool history is read from it.',
      chat: 'The server outlives the turn, so the code is derived from the turn. Summary and tool events are reported, which headless does not do.',
    },
    {
      area: 'usage',
      headless: 'Reports no tokens or cost, for the same reason.',
      chat: 'Reports tokens but no cost.',
    },
  ],
  'antigravity-cli': [
    {
      area: 'tool_rules',
      headless: 'Maps the full no-tools list to deny rules in --settings, and refuses any other disallowedTools.',
      chat: 'Ignores disallowedTools, so a run meant to have no tools would have them all.',
    },
    {
      area: 'permissions',
      headless: 'Refuses to start below Full access, checks that the CLI confirms it, and fails the run if a tool was denied.',
      chat: 'Starts at plan, ask or auto_edit too (Auto is refused). A denied request does not fail the run.',
    },
    {
      area: 'system_prompt',
      headless: 'Puts the system prompt ahead of the mission in the user prompt.',
      chat: 'Native only when the agent advertises it over ACP. Otherwise the runtime sends it as a first block.',
    },
    {
      area: 'session',
      headless: 'Passes --disable-slash-commands, so a mission that starts with a slash is plain text. --continue resumes the latest conversation.',
      chat: 'Passes no such flag, and resumes only by session id.',
    },
    {
      area: 'mcp',
      headless: 'Reads the servers in the folder\'s MCP config.',
      chat: 'Refuses to start without the Clubhouse bridge entry, nonce and port, and leaves out HTTP project servers.',
    },
    {
      area: 'exit_status',
      headless: 'Needs a SUCCESS result, and fails the run on any reported tool error.',
      chat: 'Goes by the prompt\'s stop reason alone.',
    },
    {
      area: 'usage',
      headless: 'Reports input, output, reasoning and cache read tokens.',
      chat: 'ACP reports context fill only, and a cost when it is in dollars: no token counts.',
    },
  ],
};
