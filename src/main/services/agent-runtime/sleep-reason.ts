import { outsideRemoteManagementCall } from '../remote-management-authority';
import { stripVTControlCharacters } from 'util';
/**
 * Why a durable agent went to sleep (#2104): an idle timeout, a Stop, another
 * agent's sleep_agent, or the CLI exiting on its own. Saved on the agent's
 * durable config and sent to the renderer, which shows it on the sleeping
 * card and the sidebar hover card.
 */
import type { AgentSleepInfo } from '../../../shared/types';
import type { SessionEndReason } from '../../../shared/chat';
import { IPC } from '../../../shared/ipc-channels';
import { updateDurableConfig } from '../agent-config';
import { noteAgentSleepInfo } from '../scribe/event-collector';
import { noteLastSleepReason } from './last-sleep-reason';
import { appLog } from '../log-service';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';

export interface KillRequest {
  trigger: 'user' | 'agent_tool';
  /** Name of the agent that asked, for agent_tool. */
  by?: string;
}

/** Kill requests not yet matched to an exit, per agent. */
const pendingKills = new Map<string, KillRequest>();

/** Remember who asked for this agent to stop, for the exit that follows. */
export function noteKillRequest(agentId: string, request: KillRequest): void {
  pendingKills.set(agentId, request);
}

/** Read and forget the agent's pending kill request. */
export function takeKillRequest(agentId: string): KillRequest | undefined {
  const request = pendingKills.get(agentId);
  pendingKills.delete(agentId);
  return request;
}

/** The sleep reason for an exit that followed a kill request, or a CLI that exited on its own. */
export function sleepInfoForExit(kill: KillRequest | undefined, exitCode: number, at = new Date(), startFailure?: AgentSleepInfo['startFailure']): AgentSleepInfo {
  const time = at.toISOString();
  if (kill?.trigger === 'agent_tool') return { reason: 'agent', at: time, ...(kill.by ? { by: kill.by } : {}) };
  if (kill) return { reason: 'user', at: time };
  return exitCode === 0 ? { reason: 'exited', at: time } : { reason: 'crashed', at: time, exitCode, ...(startFailure && { startFailure }) };
}

/**
 * CLIs verified to connect to the Clubhouse MCP as they start, before any
 * turn. Only for these does "exited without connecting" mean it never started:
 * another CLI may connect later, after real work (#4619 review).
 */
const CONNECTS_AT_START: ReadonlySet<string> = new Set(['claude-code']);
/** The last screen: this many non-empty lines at the end of the output. */
const LAST_SCREEN_LINES = 8;
/**
 * A CLI's own folder trust question, as its last screen shows it. Only read
 * to say why the CLI didn't start: Clubhouse never answers it (#4619).
 */
const TRUST_PROMPT = [
  /\btrust\b[^\n]{0,80}\b(?:folder|project|workspace|directory|files)\b/i,
  /\b(?:folder|project|workspace|directory)\b[^\n]{0,80}\btrust(?:ed)?\b/i,
];

/** The last few non-empty lines of a terminal's output, without escape codes. */
function lastScreen(buffer: string | undefined): string {
  const lines = stripVTControlCharacters(buffer?.slice(-4_000) ?? '').split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean);
  return lines.slice(-LAST_SCREEN_LINES).join('\n');
}

/**
 * Why a terminal CLI that exited with an error on its own never started, or
 * undefined when it did start (it connected to Clubhouse), was stopped,
 * exited cleanly, or is a CLI whose connection time says nothing about that.
 */
export function terminalStartFailure(exit: { provider: string; exitCode: number; killed: boolean; connected: boolean; bridgeOffered: boolean; buffer?: string }): AgentSleepInfo['startFailure'] {
  if (!CONNECTS_AT_START.has(exit.provider)) return undefined;
  if (exit.exitCode === 0 || exit.killed || exit.connected || !exit.bridgeOffered) return undefined;
  const screen = lastScreen(exit.buffer);
  return TRUST_PROMPT.some((re) => re.test(screen)) ? 'trust_prompt' : 'exited_before_ready';
}

/** Persist the reason on the durable config and tell the renderer. Never throws. */
export async function recordSleep(projectPath: string, agentId: string, info: AgentSleepInfo): Promise<void> {
  noteLastSleepReason(agentId, info.reason);
  noteAgentSleepInfo(agentId, projectPath, info);
  appLog('core:agent', 'info', 'Agent went to sleep', { meta: { agentId, ...info } });
  broadcastToAllWindows(IPC.AGENT.AGENT_SLEEP_REASON, agentId, info);
  try {
    await outsideRemoteManagementCall(() => updateDurableConfig(projectPath, agentId, { lastSleep: info }));
  } catch (err) {
    // telemetry-exempt: bookkeeping; the renderer already has the reason for this session.
    appLog('core:agent', 'warn', 'Failed to save sleep reason', {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * Why a chat session ended, as a sleep reason, or undefined when it isn't a
 * sleep (a fallback to the terminal).
 */
export function chatSleepInfo(
  reason: SessionEndReason,
  exitCode: number,
  kill: KillRequest | undefined,
  idleMs: number | undefined,
  at = new Date(),
): AgentSleepInfo | undefined {
  if (reason === 'idle_timeout') {
    return { reason: 'idle', at: at.toISOString(), ...(idleMs ? { idleMinutes: Math.round(idleMs / 60_000) } : {}) };
  }
  if (reason === 'fallback') return undefined;
  // A stop nobody asked for is Clubhouse's own (quitting, an interrupt that
  // fell back to stopping): no reason, as for the terminal.
  if (reason === 'stopped') return kill ? sleepInfoForExit(kill, exitCode, at) : undefined;
  return sleepInfoForExit(undefined, reason === 'error' && exitCode === 0 ? 1 : exitCode, at);
}
