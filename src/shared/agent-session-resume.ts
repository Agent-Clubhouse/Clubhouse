export interface AgentSessionResumeResult {
  version: 1;
  agentId: string;
  sessionId: string | null;
  resumed: boolean;
  started: true;
}

export function isAgentSessionResumeResult(value: unknown, agentId: string, selectedSessionId: string): value is AgentSessionResumeResult {
  const result = value as AgentSessionResumeResult | null;
  return !!result && result.version === 1 && result.agentId === agentId && result.started === true
    && typeof result.resumed === 'boolean'
    && (result.resumed ? result.sessionId === selectedSessionId : result.sessionId === null);
}
