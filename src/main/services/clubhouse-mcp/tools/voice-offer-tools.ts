import { registerGlobalTool } from '../tool-registry';
import { offerFloorByTool } from '../../voice/group/group-offer';

/** One answer for every refusal (voice-group-v1 §21): it says nothing about why. */
export const VOICE_OFFER_REFUSED = 'There is no voice reply of yours to offer the floor after.';

/**
 * #5640 D2 hand-off (voice-group-v1 §21): the Dispatcher's chat offers the
 * other agent on a group voice call the floor after its own reply. It takes
 * no arguments; the handler binds the call to this computer's one live group
 * leg with the offer on, and to the one open chat turn mapped to its live
 * delegation. Anything else gets the same refusal.
 */
export function registerVoiceOfferTools(): void {
  registerGlobalTool('voice_offer_floor', {
    description: 'On a group voice call, ask the other agent on the call to add anything after your reply to the request you are answering now. '
      + 'Call it at most once, before your final answer. No arguments. Refused when there is no such reply.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  }, async (agentId, args) => {
    if (Object.keys(args).length > 0 || !offerFloorByTool(agentId)) {
      return { content: [{ type: 'text', text: VOICE_OFFER_REFUSED }], isError: true };
    }
    return { content: [{ type: 'text', text: 'The other agent will be offered the floor after your reply.' }] };
  }, { group: 'dispatcherChat', grant: { actions: ['agent.message'], target: 'self' } });
}
