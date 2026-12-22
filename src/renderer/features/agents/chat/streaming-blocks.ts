/**
 * Splits a streaming message into its top-level Markdown blocks (#4512), so
 * chat re-renders only the block still being written.
 */
import { marked } from 'marked';

/**
 * How many blocks at the end are tokenized again as text arrives. The last one
 * is still open, and the one before it can still take it in: after a list,
 * "2" is a paragraph until ". next" makes it the list's second item.
 */
const UNSETTLED_BLOCKS = 2;

/**
 * Returns a function giving the source of each block in a growing message.
 * It remembers the settled start of the message and tokenizes only what
 * follows, so a call costs the size of the last blocks, not of the message.
 * Text that isn't a continuation of the last call's starts over.
 */
export function createBlockSplitter(): (text: string) => string[] {
  let settledSource = '';
  let settled: string[] = [];
  return (text) => {
    // As marked does, so each token's source is found where the last one ended.
    const source = text.replace(/\r\n|\r/g, '\n');
    if (!source.startsWith(settledSource)) {
      settledSource = '';
      settled = [];
    }
    const tokens = marked.lexer(source.slice(settledSource.length));
    let unsettledFrom = tokens.length;
    for (let kept = 0; unsettledFrom > 0 && kept < UNSETTLED_BLOCKS;) {
      unsettledFrom--;
      if (tokens[unsettledFrom].type !== 'space') kept++;
    }
    let end = settledSource.length;
    let next = 0;
    const done: string[] = [];
    // marked can join two tokens with a newline the source doesn't have; stop settling there.
    for (; next < unsettledFrom && source.startsWith(tokens[next].raw, end); next++) {
      end += tokens[next].raw.length;
      done.push(...blockOf(tokens[next]));
    }
    if (next > 0) {
      settledSource = source.slice(0, end);
      settled = [...settled, ...done];
    }
    return [...settled, ...tokens.slice(next).flatMap(blockOf)];
  };
}

/** A token's source as a block; none for blank lines and link definitions, which show nothing. */
function blockOf({ type, raw }: { type: string; raw: string }): string[] {
  if (type === 'space' || type === 'def') return [];
  // Blank space after a block moves in and out of its source as text arrives. It only counts in code and HTML.
  return [type === 'code' || type === 'html' ? raw : raw.trimEnd()];
}
