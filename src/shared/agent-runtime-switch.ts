export type RuntimeMode = 'chat' | 'terminal';
export interface AgentRuntimeInfo {
  version: 1;
  agentId: string;
  running: boolean;
  chat: boolean;
  chatAvailable: boolean;
  switchAvailable: boolean;
  runtime: RuntimeMode;
  nextRuntime: RuntimeMode;
  /** Current app chat session, never a saved native session or launch promise. */
  sessionId: string | null;
}
export interface AgentRuntimeSwitchResult {
  version: 1;
  agentId: string;
  runtime: RuntimeMode;
  sessionId: string | null;
  resumed: boolean;
}
export function isAgentRuntimeInfo(value: unknown, agentId: string): value is AgentRuntimeInfo {
  const v = value as AgentRuntimeInfo | null;
  return !!v && v.version === 1 && v.agentId === agentId
    && [v.running, v.chat, v.chatAvailable, v.switchAvailable].every((field) => typeof field === 'boolean')
    && (v.runtime === 'chat' || v.runtime === 'terminal') && (v.nextRuntime === 'chat' || v.nextRuntime === 'terminal')
    && (v.sessionId === null || typeof v.sessionId === 'string');
}
export function isRuntimeSwitchResult(value: unknown, agentId: string): value is AgentRuntimeSwitchResult {
  const v = value as AgentRuntimeSwitchResult | null;
  return !!v && v.version === 1 && v.agentId === agentId && (v.runtime === 'chat' || v.runtime === 'terminal')
    && typeof v.resumed === 'boolean' && (v.sessionId === null || typeof v.sessionId === 'string');
}
