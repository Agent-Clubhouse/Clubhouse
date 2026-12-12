/**
 * Echo defence for group calls (#5640 D3). While a Dispatcher is heard, the
 * person's microphone can pick up its voice past echo cancellation. A speech
 * start alone never barges in then: the person's words must confirm it, and
 * words that are only the heard Dispatcher's own reply read back are echo.
 */

/** Words that match the heard reply are echo only from this many on; fewer are too short to tell. */
export const GROUP_ECHO_MIN_WORDS = 3;

function words(text: string): string[] {
  return text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^\p{L}\p{N}'\s]+/gu, ' ').split(/\s+/).filter((w) => w.length > 0);
}

/** Words the person says to stop a voice: alone (or two of them), they always barge in, even when the reply has them. */
// Not "hold" alone: replies say it ("hold the release"); only "hold on" is a stop.
const STOP_WORDS = new Set(['stop', 'wait', 'pause', 'cancel', 'enough']);

/** One or two stop words ("stop", "wait", "hold on", "stop, stop"). */
function onlyStopWords(said: readonly string[]): boolean {
  const units: string[] = [];
  for (const word of said) {
    const [previous] = units.slice(-1);
    if (word === 'on' && previous === 'hold') units.splice(-1, 1, 'hold on');
    else units.push(word);
  }
  return units.length <= 2 && units.every((u) => u === 'hold on' || STOP_WORDS.has(u));
}

/**
 * The person's words so far in one utterance, against the heard Dispatcher's
 * current reply. Known limit: echo that begins exactly with a stop word the
 * reply says ("Wait for the build…") reads as 'real' on its first word or two
 * and barges in; a stop word alone can't be told from the person saying it.
 * The verdict:
 * - 'real': words that aren't in the reply, so the person is talking, or
 *   only one or two stop words ("stop", "wait", "hold on", "pause",
 *   "cancel", "enough"), which always barge in;
 * - 'echo': at least GROUP_ECHO_MIN_WORDS words that run, in order, inside the
 *   reply (the last may be cut short mid-word, as deltas stream);
 * - 'wait': no words yet, or too few to tell.
 */
export function groupEchoVerdict(text: string, reply: string): 'real' | 'echo' | 'wait' {
  const said = words(text);
  if (said.length === 0) return 'wait';
  if (onlyStopWords(said)) return 'real';
  const heard = words(reply);
  const last = said.length - 1;
  let inside = false;
  for (let start = 0; start + said.length <= heard.length && !inside; start++) {
    inside = said.every((w, i) => {
      const [h = ''] = heard.slice(start + i, start + i + 1);
      return i === last ? h.startsWith(w) : h === w;
    });
  }
  if (!inside) return 'real';
  return said.length >= GROUP_ECHO_MIN_WORDS ? 'echo' : 'wait';
}
