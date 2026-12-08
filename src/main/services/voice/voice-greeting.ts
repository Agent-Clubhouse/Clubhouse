/**
 * The call greeting: the voice speaks first when a call starts, with one or
 * two short, generic sentences. It is one line of the call's instructions,
 * the same way Test this voice asks for its intro (voice-preview.ts): GPT-Live
 * documents no client event that makes the model speak first, so the
 * instruction asks for it at the start of the session.
 *
 * - Once per call. The instructions are set when the session is created; a
 *   resume from standby is the same session and creates nothing, and the line
 *   says not to greet again.
 * - Barge-in: GPT-Live stops its own speech when the person talks, and the
 *   line asks it to stop and listen. The greeting is the voice's own speech,
 *   never the person's turn, so nothing is sent to the Dispatcher for it.
 * - Uses nothing beyond what the voice is already told (its name). No reads,
 *   no port, nothing about approvals.
 * - First person, and never names the role or its controller.
 */
export const CALL_GREETING_INSTRUCTION = [
  'As soon as the call starts, speak first: greet the person in one or two short, casual sentences, in the first person, like "Hey, what\'s going on?"',
  'Keep it generic: no status, no news and nothing about their work.',
  'Greet only once, at the start; never again in this call, even after a pause.',
  'If they start talking, stop and listen.',
].join(' ');
