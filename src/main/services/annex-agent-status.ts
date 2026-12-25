/** What an agent here is doing, as other computers and phones are told: running or not, its detailed status, how it runs and when it was last active. */
import type { ChatSessionState } from '../../shared/chat';
import { chatDetailedStatus } from '../../shared/chat-agent-status';
import type { AgentDetailedState, AgentDetailedStatus, AgentExecutionMode, AgentHookEvent, HookEventKind } from '../../shared/types';
import { getAgentRuntime, isChatAgent } from './agent-runtime';
import { isHeadlessAgent } from './agent-system';
import * as ptyManager from './pty-manager';
import { terminalPromptState } from './terminal-prompt-state';

/**
 * Check if an agent is currently running in any execution mode.
 * Centralises the compound check so new execution modes only need updating here.
 */
export function isAgentRunning(agentId: string): boolean {
  return ptyManager.isRunning(agentId) || isHeadlessAgent(agentId) || isChatAgent(agentId);
}

export const detailedStatusCache = new Map<string, AgentDetailedStatus>();
const STALE_THRESHOLD_MS = 30_000;

/** What each hook event says an agent is doing. */
const HOOK_STATUS: Record<HookEventKind, { state: AgentDetailedState; message(event: AgentHookEvent): string }> = {
  pre_tool: { state: 'working', message: (event) => event.toolVerb || 'Working' },
  post_tool: { state: 'idle', message: () => 'Thinking' },
  tool_error: { state: 'tool_error', message: (event) => event.toolName ? `${event.toolName} failed` : 'Tool failed' },
  stop: { state: 'idle', message: () => 'Idle' },
  notification: { state: 'idle', message: (event) => event.message || 'Notification' },
  permission_request: { state: 'needs_permission', message: (event) => event.permissionReason || 'Needs permission' },
  permission_resolved: { state: 'idle', message: () => 'Thinking' },
};

export function hookEventToDetailedStatus(event: AgentHookEvent): AgentDetailedStatus {
  if (event.terminalState) {
    return { state: event.terminalState, message: event.terminalState === 'working' ? 'Working' : 'Idle', timestamp: event.timestamp };
  }
  const { state, message } = HOOK_STATUS[event.kind] ?? HOOK_STATUS.stop;
  return { state, message: message(event), toolName: event.toolName, timestamp: event.timestamp };
}

/**
 * `chatState` lets a chat event say the state it moves to before the runtime
 * reports it: turn_started is published before the runtime sets 'running'.
 */
export function getDetailedStatus(agentId: string, chatState?: ChatSessionState): AgentDetailedStatus | null {
  const terminalPrompt = terminalPromptState.get(agentId);
  if (terminalPrompt) return { ...terminalPrompt, state: 'needs_permission' };
  let status = detailedStatusCache.get(agentId);

  // Clear stale statuses (except needs_permission, which persists)
  if (status && status.state !== 'needs_permission' && status.state !== 'waiting_input' && Date.now() - status.timestamp > STALE_THRESHOLD_MS) {
    detailedStatusCache.delete(agentId);
    status = undefined;
  }

  // A chat agent's hook status only moves on tool and permission events, so
  // a long think or tool call goes stale mid-turn. Its chat session's state
  // says Working, as the app's chat header does (#2208).
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind === 'chat' && runtime.isRunning()) {
    status = chatDetailedStatus({ status: 'running' }, status, { state: chatState ?? runtime.getState(), turnStartedAt: runtime.getTurnStartedAt?.() ?? null });
  }
  return status ?? null;
}

/** Resolve the execution mode of an agent. */
export function getAgentExecutionMode(agentId: string): AgentExecutionMode {
  if (isChatAgent(agentId)) return 'chat';
  if (isHeadlessAgent(agentId)) return 'headless';
  return 'pty';
}

/** ms since epoch of each agent's latest chat event, status change, spawn or wake while the server runs. */
export const agentLastActivity = new Map<string, number>();

/** Record activity (never moving the time backwards) and return the agent's latest. */
export function noteAgentActivity(agentId: string, at: number = Date.now()): number {
  const latest = Math.max(at, agentLastActivity.get(agentId) ?? 0);
  agentLastActivity.set(agentId, latest);
  return latest;
}

/** Latest activity, else when the agent was created (0 if unknown). */
export function lastActivityAt(agentId: string, createdAt?: string | number): number {
  const recorded = agentLastActivity.get(agentId);
  if (recorded !== undefined) return recorded;
  const created = typeof createdAt === 'number' ? createdAt : Date.parse(createdAt ?? '');
  return Number.isFinite(created) ? created : 0;
}
