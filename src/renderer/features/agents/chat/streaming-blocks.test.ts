import { afterEach, describe, expect, it, vi } from 'vitest';
import { marked } from 'marked';
import { createBlockSplitter } from './streaming-blocks';

afterEach(() => { vi.restoreAllMocks(); });

/** What tokenizing the whole text at once gives. */
const whole = (text: string) => createBlockSplitter()(text);

describe('createBlockSplitter', () => {
  it('gives one block per top-level block, and none for blank space or link definitions', () => {
    expect(whole('')).toEqual([]);
    expect(whole('\n\n  \n')).toEqual([]);
    expect(whole('one')).toEqual(['one']);
    expect(whole('one\n\n')).toEqual(['one']);
    expect(whole('# Title\n\npara\nline two\n\n- a\n- b\n\n[d]: https://example.com\n\nend')).toEqual(['# Title', 'para\nline two', '- a\n- b', 'end']);
  });

  it('keeps blank lines inside code, where they show', () => {
    expect(whole('```\na\n\n')).toEqual(['```\na\n\n']);
  });

  it.each([
    ['prose, headings and rules', '# One\n\ntext *a*\nmore\n\nTitle\n=====\n\nbefore\n\n---\n\nafter\n\nlast'],
    ['an ordered list whose items are apart', 'intro\n\n1. a\n\n2. b\n\n   still b\n\n10. c\n\nend\n\nmore'],
    ['a bullet list, then a rule', '- a\n\n- b\n\n  still b\n\n---\n\nend'],
    ['code with blank lines', 'x\n\n```js\nconst a = 1;\n\n\nconst b = 2;\n```\n\n    indented\n\n    more\n\nend'],
    ['tables, quotes and HTML', '| a | b |\n| - | - |\n| 1 | 2 |\n\n> quote\n> more\n\n<div>\nx\n</div>\n\nend\n\nlast'],
    ['Windows line ends', 'one\r\n\r\n- a\r\n- b\r\n\r\ntwo\r\n\r\nthree'],
  ])('gives the same blocks for text that arrives a character at a time: %s', (_name, text) => {
    const split = createBlockSplitter();
    for (let end = 1; end <= text.length; end++) {
      const soFar = text.slice(0, end);
      expect(split(soFar), JSON.stringify(soFar)).toEqual(whole(soFar));
    }
  });

  it('starts over for text that does not continue the last', () => {
    const split = createBlockSplitter();
    split('one\n\ntwo\n\nthree\n\nfour');
    expect(split('other\n\ntext')).toEqual(['other', 'text']);
    expect(split('one\n\ntwo\n\nthree\n\nfour')).toEqual(['one', 'two', 'three', 'four']);
  });

  it('tokenizes only the last blocks again', () => {
    const split = createBlockSplitter();
    const text = Array.from({ length: 50 }, (_, i) => `paragraph ${i}`).join('\n\n');
    split(text);
    const lexer = vi.spyOn(marked, 'lexer');
    expect(split(`${text} grows`)).toHaveLength(50);
    expect(lexer.mock.calls.map(([source]) => source)).toEqual(['paragraph 48\n\nparagraph 49 grows']);
  });
});
