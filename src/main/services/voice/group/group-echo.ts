/**
 * Echo defence for group calls (#5640 D3). While a Dispatcher is heard, the
 * person's microphone can pick up its voice past echo cancellation. A speech
 * start alone never barges in then: the person's words must confirm it, and
 * words that are only the heard Dispatcher's own reply read back are echo.
 */

/** Words that match the heard reply are echo only from this many on; fewer are too short to tell. */
export const GROUP_ECHO_MIN_WORDS = 3;

function words(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, ' ').split(/\s+/).filter((w) => w.length > 0);
}

/**
 * The person's words so far in one utterance, against the heard Dispatcher's
 * current reply:
 * - 'real': words that aren't in the reply, so the person is talking;
 * - 'echo': at least GROUP_ECHO_MIN_WORDS words that run, in order, inside the
 *   reply (the last may be cut short mid-word, as deltas stream);
 * - 'wait': no words yet, or too few to tell.
 */
export function groupEchoVerdict(text: string, reply: string): 'real' | 'echo' | 'wait' {
  const said = words(text);
  if (said.length === 0) return 'wait';
  const heard = words(reply);
  const last = said.length - 1;
  let inside = false;
  for (let start = 0; start + said.length <= heard.length && !inside; start++) {
    inside = said.every((w, i) => (i === last ? heard[start + i].startsWith(w) : heard[start + i] === w));
  }
  if (!inside) return 'real';
  return said.length >= GROUP_ECHO_MIN_WORDS ? 'echo' : 'wait';
}
