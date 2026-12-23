/**
 * The pull requests a hand-off note names in short form ("PR #12", "PRs 12 and
 * 13", "#12 as <commit>"), as URLs in the helper's own repository
 * (docs/helper-evals.md).
 *
 * A missed link is better than a wrong one. A number alone is as likely an
 * issue, so the note must say it is a pull request, or give the commit it
 * became. A sentence that names another repository, or someone else's work
 * ("after PR #12"), counts for nothing. Full URLs are handled by
 * helperArtifactRefs, which keeps the repository they name.
 */
import type { HelperArtifactRef } from '../../shared/helper-evals';
import { cleanHelperEvalText, httpUrlSpans } from './helper-evals-store';

/** What may not follow a number: more of a number, date or version, "of 3", "part 2", or something being counted. */
const END = String.raw`(?![\w]|[.,]\d|[-/]\d|\s+(?:of|out\s+of)\s+\d|\s+(?:part|phase|slice|step|stage)\b|\s+(?:files?|commits?|lines?|comments?|days?|hours?|tests?)\b)`;
const NAMED = new RegExp(String.raw`(?<![\w/#-])(PRs?|pull\s+requests?)\s*[:=]?\s*(#?)(\d{1,7})${END}`, 'gi');
/** The rest of "PRs #12, #13 and #14". The number after "and" is the last one. */
const LISTED = new RegExp(String.raw`(\s*,?\s*and\s+|\s*[&+]\s*|\s*,\s*|\s*/\s*)#(\d{1,7})${END}`, 'y');
/** "PRs 12 and 13" with nothing after it: in "PRs 12 and 15 reviews" the second number is a count. */
const LISTED_BARE = /\s+and\s+(\d{2,7})(?=\s*(?:$|[;:)\n]|[.,](?!\d)))/y;
/** "#12 as 3129b9b": the commit it was merged as. */
const AS_COMMIT = /(?<![\w/#.-])#(\d{1,7})\s+as\s+`?(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi;

/** Words just before a mention that make it another change, or an issue. */
const OTHER_WORK = new RegExp(String.raw`\b(?:${[
  'revert(?:s|ed|ing)?', 'supersed(?:es?|ed|ing)', 'replac(?:es?|ed|ing)', String.raw`follow(?:s|ed|ing)?(?:[- ]?up)?(?:\s+(?:to|of|for|on))?`,
  String.raw`(?:based|stacked|depends?|builds?|built|rebased)\s+(?:on|onto)`, String.raw`on\s+top\s+of`, String.raw`blocked\s+by`, String.raw`conflicts?\s+with`,
  'after', 'before', 'since', 'until', 'against', 'unlike', 'than', 'not', 'for', 'to', 'of', 'issues?', 'epic', 'part', 'refs?',
  'fix(?:es|ed|ing)?', 'clos(?:es?|ed|ing)', 'resolv(?:es?|ed|ing)', 'review(?:s|ed|ing)?', 'approv(?:es?|ed|ing)',
].join('|')})(?:\s+(?:the|my|your|their|our|an?|earlier|merged|open|original))*\s*[:(]?\s*$`, 'i');
const SENTENCE_END = /[.!?](?=\s)|[;\n]/g;
/** "owner/name", not a path with more parts, and not a branch when the note calls it one. */
const REPOSITORY = /(?<![\w./-])(?<!\bbranch(?:es)?\s+[`'"]?)(?=[\w.-]*[a-z])[\w.-]+\/(?=[\w.-]*[a-z])[\w.-]*[\w-](?![\w/-])/gi;
const GITHUB_REPOSITORY = /github\.com\/([\w.-]+\/[\w.-]+)/gi;

/** The pull requests `note` hands off, in `repo` ("owner/name"). */
export function pullRequestRefs(note: string, repo: string): HelperArtifactRef[] {
  const full = cleanHelperEvalText(note, 2_000).text;
  let text = full;
  for (const { start, end } of httpUrlSpans(text)) text = text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
  const ends = [...text.matchAll(SENTENCE_END)].map((match) => match.index);
  const numbers = new Set<number>();
  const own = (index: number): boolean => {
    if (OTHER_WORK.test(text.slice(Math.max(0, index - 200), index))) return false;
    const start = (ends.filter((end) => end < index).pop() ?? -1) + 1;
    const end = ends.find((at) => at >= index) ?? text.length;
    const named = [
      ...[...text.slice(start, end).matchAll(REPOSITORY)].map((match) => match[0]),
      ...[...full.slice(start, end).matchAll(GITHUB_REPOSITORY)].map((match) => match[1].replace(/\.git$/, '')),
    ];
    return named.every((name) => name.toLowerCase() === repo.toLowerCase());
  };
  for (const match of text.matchAll(NAMED)) {
    // "PR 2" without a "#" is usually the second of a series.
    if ((!match[2] && match[3].length < 2) || !own(match.index)) continue;
    numbers.add(Number(match[3]));
    if (!/s$/i.test(match[1])) continue;
    const end = match.index + match[0].length;
    if (!match[2]) {
      LISTED_BARE.lastIndex = end;
      const second = LISTED_BARE.exec(text);
      if (second) numbers.add(Number(second[1]));
      continue;
    }
    LISTED.lastIndex = end;
    for (let next = LISTED.exec(text); next; next = LISTED.exec(text)) {
      numbers.add(Number(next[2]));
      if (next[1].includes('and')) break;
    }
  }
  for (const match of text.matchAll(AS_COMMIT)) if (own(match.index)) numbers.add(Number(match[1]));
  numbers.delete(0);
  return [...numbers].map((n) => ({ kind: 'pr', ref: `https://github.com/${repo}/pull/${n}` }));
}
