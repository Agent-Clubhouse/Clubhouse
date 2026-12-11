/**
 * The call greeting: the voice speaks first when a new call starts, with one
 * or two short, generic sentences.
 *
 * - Session instructions include CALL_GREETING_INSTRUCTION on fresh calls
 *   (omitted on paired-device resumes).
 * - Right after attach on a fresh call, triggerCallGreeting() sends
 *   CALL_GREETING_TRIGGER once via `session.promptStart(...)` (on GPT-Live,
 *   `session.instructions.append` with `delegation_id: null`, documented in
 *   https://developers.openai.com/api/docs/guides/live-conversations and
 *   https://developers.openai.com/api/reference/resources/live/sideband-websocket,
 *   read 2026-12-08; best-effort, not strictly guaranteed by the API). The
 *   adapter holds it for session.started and drops it if the person talks first.
 * - Never on resume (`resumed: true`) or standby wake (`session.resumed` is
 *   the same session and never calls triggerCallGreeting).
 * - Barge-in: GPT-Live stops its own speech when the person talks, and the
 *   prompt asks it to stop and listen. The greeting is the voice's own speech,
 *   never a delegation or person turn, so nothing reaches the Dispatcher.
 * - Uses nothing beyond what the voice is already told (its name). No reads,
 *   no port, nothing about approvals.
 * - First person, and never names the role or its controller.
 */
import type { VoiceBackendInfo } from '../../../shared/voice';
import type { VoiceBackendSession } from './backend';

export const CALL_GREETING_INSTRUCTION = [
  'As soon as the call starts, speak first: greet the person in one or two short, casual sentences, in the first person, like "Hey, what\'s going on?"',
  'Keep it generic: no status, no news and nothing about their work.',
  'Greet only once, at the start; never again in this call, even after a pause.',
  'If they start talking, stop and listen.',
].join(' ');

/** What a backend that can only play exact text says to open a call (the example in the instructions above). */
export const CALL_GREETING_LINE = "Hey, what's going on?";

/**
 * One-shot startup trigger sent once right after attach on a fresh call
 * (never on resume or standby). First person only; no role/controller words.
 */
export const CALL_GREETING_TRIGGER = [
  'The call just started. Immediately speak first now: greet the person once in one or two short, casual sentences in the first person, like "Hey, what\'s going on?"',
  'Keep it generic: no status, no news and nothing about their work.',
  'If they start talking, stop and listen.',
].join(' ');

/**
 * Trigger the one-shot opening greeting on a freshly attached call session.
 * Never fires on resumed calls, closed sessions, or backends without
 * `supportsOpeningPrompt`. Swallows send errors so a live call never drops
 * because a best-effort greeting could not be sent.
 */
export function triggerCallGreeting(
  session: Pick<VoiceBackendSession, 'promptStart' | 'isClosed'>,
  info: Pick<VoiceBackendInfo, 'supportsOpeningPrompt'>,
  options: { resumed?: boolean } = {},
): boolean {
  if (options.resumed === true) return false;
  if (info.supportsOpeningPrompt !== true) return false;
  if (session.isClosed || typeof session.promptStart !== 'function') return false;
  try {
    session.promptStart(CALL_GREETING_TRIGGER, CALL_GREETING_LINE);
    return true;
  } catch {
    // telemetry-exempt: best-effort greeting trigger must never tear down a live call.
    return false;
  }
}
