/**
 * The pull requests a hand-off note names in short form ("PR #12", "PR 12",
 * "merged #12"), as URLs in the helper's own repository (docs/helper-evals.md).
 *
 * A bare "#12" is as likely an issue, and "after PR #12" names someone else's
 * work, so a mention counts only when the words around it say it is the pull
 * request handed off. Anything unclear is left out. Full URLs are handled by
 * helperArtifactRefs, which keeps the repository they name.
 */
import type { HelperArtifactRef } from '../../shared/helper-evals';
import { cleanHelperEvalText, httpUrlSpans } from './helper-evals-store';

/** What may not follow a number: more of a number, date or version, "of 3", or something being counted. */
const END = String.raw`(?![\w]|[.,]\d|[-/]\d|\s+(?:of|out\s+of)\s+\d|\s+(?:files?|commits?|lines?|comments?|days?|hours?)\b)`;
const NAMED = new RegExp(String.raw`(?<![\w/#-])(PRs?|pull\s+requests?)\s*[:=]?\s*(#?)(\d{1,7})${END}`, 'gi');
const LISTED = new RegExp(String.raw`(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*[&+]\s*)#(\d{1,7})${END}`, 'y');
const MERGED = new RegExp(String.raw`\b(?:squash[- ]?)?merged\s+(?:(?:as|in|via)\s+)?#(\d{1,7})${END}`, 'gi');
const WAS_MERGED = /(?<![\w/#.-])#(\d{1,7})\s+(?:(?:is|was|has\s+been)\s+)?(?:squash[- ]?)?merged\b/gi;
const WHOLE_NOTE = /^\s*#(\d{1,7})\s*[.!]?\s*$/;

/** Words just before a mention that make it another change, or an issue. */
const OTHER_WORK = new RegExp(String.raw`\b(?:${[
  'revert(?:s|ed|ing)?', 'supersed(?:es?|ed|ing)', 'replac(?:es?|ed|ing)', String.raw`follow(?:s|ed|ing)?(?:[- ]?up)?(?:\s+(?:to|of|for|on))?`,
  String.raw`(?:based|stacked|depends?|builds?|built|rebased)\s+(?:on|onto)`, String.raw`on\s+top\s+of`, String.raw`blocked\s+by`, String.raw`conflicts?\s+with`,
  'after', 'before', 'since', 'until', 'against', 'unlike', 'than', 'not', 'for', 'to', 'of', 'issues?', 'epic', 'part', 'refs?',
  'fix(?:es|ed|ing)?', 'clos(?:es?|ed|ing)', 'resolv(?:es?|ed|ing)', 'review(?:s|ed|ing)?', 'approv(?:es?|ed|ing)',
].join('|')})(?:\s+(?:the|my|your|their|our|an?|earlier|merged|open|original))*\s*[:(]?\s*$`, 'i');
const REPOSITORY = /([\w.-]+\/[\w.-]+)\s*[:(]?\s*$/;

/** The pull requests `note` hands off, in `repo` ("owner/name"). */
export function pullRequestRefs(note: string, repo: string): HelperArtifactRef[] {
  let text = cleanHelperEvalText(note, 2_000).text;
  for (const { start, end } of httpUrlSpans(text)) text = text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
  const numbers = new Set<number>();
  const own = (index: number): boolean => {
    const before = text.slice(Math.max(0, index - 200), index);
    const named = REPOSITORY.exec(before)?.[1];
    return !OTHER_WORK.test(before) && (!named || named.toLowerCase() === repo.toLowerCase());
  };
  for (const match of text.matchAll(NAMED)) {
    // "PR 2" without a "#" is usually the second of a series.
    if ((!match[2] && match[3].length < 2) || !own(match.index)) continue;
    numbers.add(Number(match[3]));
    if (!/s$/i.test(match[1])) continue;
    LISTED.lastIndex = match.index + match[0].length;
    for (let next = LISTED.exec(text); next; next = LISTED.exec(text)) numbers.add(Number(next[1]));
  }
  for (const pattern of [MERGED, WAS_MERGED]) {
    for (const match of text.matchAll(pattern)) if (own(match.index)) numbers.add(Number(match[1]));
  }
  const whole = WHOLE_NOTE.exec(text);
  if (whole) numbers.add(Number(whole[1]));
  numbers.delete(0);
  return [...numbers].map((n) => ({ kind: 'pr', ref: `https://github.com/${repo}/pull/${n}` }));
}
