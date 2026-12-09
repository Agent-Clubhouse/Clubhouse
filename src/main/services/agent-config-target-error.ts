/** Main-only lookup outcome; remote readers map the type without exposing its message. */
export class AgentConfigTargetNotFoundError extends Error {
  readonly code = 'agent_not_found';

  constructor(message = 'No registered agent matches that reference.') {
    super(message);
  }
}
