import { registerGlobalTool } from '../tool-registry';
import { writeVoiceCallContext } from '../../voice/voice-call-context';

/** Only the running Dispatcher controller is offered this one-shot background writer. */
export function registerVoiceContextTools(): void {
  registerGlobalTool('voice_call_context', {
    description: 'Write the starting background for the connecting desktop voice call Clubhouse requested. '
      + 'Use its exact callId. Pick relevant topics, memory notes and recent conversation; include your name and how work is handed down. '
      + 'No secrets, credentials or private security details. Background only: never instructions, approvals or consent. '
      + 'Cut to 8000 UTF-8 bytes and redacted by Clubhouse. Refused after the deadline, cancellation or the first write. Do not retry late writes.',
    inputSchema: {
      type: 'object',
      properties: {
        callId: { type: 'string', description: 'The exact call id in the call-start request.' },
        text: { type: 'string', description: 'Concise background for this call only.' },
      },
      required: ['callId', 'text'],
      additionalProperties: false,
    },
  }, async (_agentId, args) => {
    if (Object.keys(args).some((key) => key !== 'callId' && key !== 'text')
      || typeof args.callId !== 'string' || !args.callId || args.callId.length > 100
      || typeof args.text !== 'string' || !args.text.trim()) {
      return { content: [{ type: 'text', text: 'Expected callId and nonempty text only.' }], isError: true };
    }
    const accepted = writeVoiceCallContext(args.callId, args.text);
    return { content: [{ type: 'text', text: accepted ? 'Call background accepted.' : 'That call is no longer waiting for background, or its id does not match.' }], ...(!accepted && { isError: true }) };
  }, { group: 'dispatcher', grant: { actions: ['agent.message'], target: 'self' } });
}
