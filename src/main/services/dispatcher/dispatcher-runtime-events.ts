/** Main-only observation of the exact runtime, with no live-view publication. */
import type { AgentRuntime, ChatEvent } from '../../../shared/chat';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent, type InstallationOutput } from '../agent-runtime/chat-event-bus';

export function onDispatcherRuntimeEvent(matches: (agentId: string) => boolean, listener: (event: ChatEvent) => void): () => void {
  const seen = new WeakSet<ChatEvent>();
  const watching = new Map<AgentRuntime, () => void>();
  const receive = (event: ChatEvent) => {
    if (!matches(event.agentId) || seen.has(event)) return;
    const runtime = getAgentRuntime(event.agentId);
    const currentSession = runtime?.getSessionId?.();
    if (currentSession && currentSession !== event.sessionId) return;
    seen.add(event);
    if (runtime) watchTerminal(runtime);
    listener(event);
  };
  const watchTerminal = (runtime: AgentRuntime) => {
    if (watching.has(runtime) || !runtime.onEvent) return;
    // Retirement has no live content lease. Observe only the terminal fact for
    // this exact runtime.
    const offEvent = runtime.onEvent((event) => {
      if (event.type === 'session_ended' && getAgentRuntime(event.agentId) === runtime) receive(event);
    });
    const cleanup = () => { offEvent(); offExit(); watching.delete(runtime); };
    const offExit = runtime.onExit(cleanup);
    watching.set(runtime, cleanup);
  };
  const captureDispatcherRuntime = (origin: InstallationOutput) => {
    const runtime = getAgentRuntime(origin.agentId);
    if (!matches(origin.agentId) || !runtime || !origin.isRuntime(runtime) || origin.stale()) return undefined;
    watchTerminal(runtime);
    return (event: ChatEvent) => { if (!origin.stale()) receive(event); };
  };
  const off = onChatEvent(receive, captureDispatcherRuntime);
  return () => { off(); for (const stop of [...watching.values()]) stop(); };
}
