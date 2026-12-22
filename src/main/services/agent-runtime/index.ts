/**
 * Agent runtime registry: the one place call sites get an AgentRuntime for a
 * live agent, whether it runs in a terminal or in chat
 * (docs/structured-chat-research.md §7.2).
 */

import * as ptyManager from '../pty-manager';
import { agentRegistry } from '../agent-registry';
import type { AgentRuntime } from '../../../shared/chat';
import { PtyAgentRuntime } from './pty-runtime';
import { isShellSession } from '../pty-shell-sessions';

const chatRuntimes = new Map<string, AgentRuntime>();

export function registerChatRuntime(runtime: AgentRuntime): void {
  chatRuntimes.set(runtime.agentId, runtime);
}

export function unregisterChatRuntime(agentId: string, runtime?: AgentRuntime): void {
  if (!runtime || chatRuntimes.get(agentId) === runtime) chatRuntimes.delete(agentId);
}

/**
 * Runtime for a live agent: its chat runtime, or a PTY runtime when a
 * terminal is running. Headless and sleeping agents have none.
 */
export function getAgentRuntime(agentId: string): AgentRuntime | undefined {
  const chat = chatRuntimes.get(agentId);
  if (chat) return chat;
  // A plain shell running under this id is someone's terminal, never the agent's: nothing is sent to it.
  if (isShellSession(agentId)) return undefined;
  // Same test the call sites used before the seam: the registry says it's a
  // terminal agent. Unregistered PTYs (e.g. during spawn) fall back to liveness.
  const reg = agentRegistry.get(agentId);
  if (reg) return reg.runtime === 'pty' ? new PtyAgentRuntime(agentId) : undefined;
  if (ptyManager.isRunning(agentId)) return new PtyAgentRuntime(agentId);
  return undefined;
}

/** The live terminal process's identity, to tell the process a caller created from a later one. */
export function terminalProcessIdentity(agentId: string): string | undefined {
  return ptyManager.processIdentity(agentId);
}

/** Every registered chat runtime, for shutdown. */
export function listChatRuntimes(): AgentRuntime[] {
  return [...chatRuntimes.values()];
}

/** A chat runtime runs the agent, including while it swaps sessions for a clear. */
export function isChatAgent(agentId: string): boolean {
  const runtime = chatRuntimes.get(agentId);
  return !!runtime && (runtime.isRunning() || runtime.isSwappingSession?.() === true);
}

/** Whether a chat runtime is registered under this id, running or not. */
export function hasChatRuntime(agentId: string): boolean {
  return chatRuntimes.has(agentId);
}

/** For tests. */
export function clearChatRuntimes(): void {
  chatRuntimes.clear();
}

export { PtyAgentRuntime } from './pty-runtime';
export { AgentStoppingError, isAgentStoppingError } from './agent-stopping';
export { ChatAgentRuntime } from './chat-runtime';
export { onChatEvent, publishChatEvent } from './chat-event-bus';
export { readChatTranscript, listChatSessions } from './chat-transcript';
export { registerChatDriver, resolveChatDriver } from './chat-drivers';
export { runChatOneShot, startChatOneShot } from './chat-one-shot';
export type {
  ChatOneShotHandle, ChatOneShotOptions, ChatOneShotPermission, ChatOneShotResult, ChatOneShotStatus, ChatOneShotUsage,
} from './chat-one-shot';
export { HEADLESS_TO_CHAT_PROVIDER_GAPS } from '../../../shared/providers/headless-to-chat-gaps';
