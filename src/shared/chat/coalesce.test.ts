import { describe, expect, it } from 'vitest';
import { coalesceUpdateContent, coalesceUpdateTexts } from './coalesce';
import type { ContentBlock } from './events';

describe('coalesceUpdateTexts', () => {
  it('returns just the zero-count header for no updates', () => {
    expect(coalesceUpdateTexts([])).toBe('0 updates, oldest first:');
  });

  it('leaves a single update untouched, including whitespace', () => {
    const update = '  first line\nsecond line\n';
    expect(coalesceUpdateTexts([update])).toBe(update);
    expect(coalesceUpdateTexts([''])).toBe('');
  });

  it('uses a blank line between the header and each of two sections', () => {
    expect(coalesceUpdateTexts(['one', 'two'])).toBe(
      '2 updates, oldest first:\n\n--- 1 of 2 ---\none\n\n--- 2 of 2 ---\ntwo',
    );
  });

  it('numbers updates in order and preserves empty and multiline sections', () => {
    expect(coalesceUpdateTexts(['first\nline two', '', ' last '])).toBe(
      '3 updates, oldest first:' +
      '\n\n--- 1 of 3 ---\nfirst\nline two' +
      '\n\n--- 2 of 3 ---\n' +
      '\n\n--- 3 of 3 ---\n last ',
    );
  });
});

describe('coalesceUpdateContent', () => {
  it('returns a single header block for no messages', () => {
    expect(coalesceUpdateContent([])).toStrictEqual([{ type: 'text', text: '0 updates, oldest first:' }]);
  });

  it('returns the original blocks of a single message without wrapping them', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'see file' },
      { type: 'file', path: 'report.txt' },
    ];
    expect(coalesceUpdateContent([blocks])).toBe(blocks);
  });

  it('leaves a single text-only message split into its original blocks', () => {
    const blocks: ContentBlock[] = [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }];
    expect(coalesceUpdateContent([blocks])).toBe(blocks);
  });

  it('uses a single newline between text blocks and a blank line between updates', () => {
    const content = coalesceUpdateContent([
      [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }],
      [{ type: 'text', text: 'three' }],
    ]);
    expect(content).toStrictEqual([{
      type: 'text',
      text: '2 updates, oldest first:\n\n--- 1 of 2 ---\none\ntwo\n\n--- 2 of 2 ---\nthree',
    }]);
  });

  it('joins text blocks within each message, retaining empty blocks and messages', () => {
    const content = coalesceUpdateContent([
      [{ type: 'text', text: ' a ' }, { type: 'text', text: '' }, { type: 'text', text: 'b' }],
      [],
      [{ type: 'text', text: 'c\nd' }],
    ]);
    expect(content).toStrictEqual([
      { type: 'text', text: coalesceUpdateTexts([' a \n\nb', '', 'c\nd']) },
    ]);
  });

  it.each([
    { type: 'image', mimeType: 'image/png', data: 'YWJj', width: 2, height: 1 },
    { type: 'file', path: 'notes.txt', name: 'Notes' },
    { type: 'resource', uri: 'notes:summary', text: 'summary' },
  ] satisfies ContentBlock[])('preserves the $type block and labels every message in order', (attachment) => {
    const first: ContentBlock = { type: 'text', text: 'before' };
    const caption: ContentBlock = { type: 'text', text: 'caption' };
    Object.freeze(attachment);
    const content = coalesceUpdateContent([[first], [caption, attachment]]);

    expect(content).toStrictEqual([
      { type: 'text', text: '2 updates, oldest first:' },
      { type: 'text', text: '--- 1 of 2 ---' },
      first,
      { type: 'text', text: '--- 2 of 2 ---' },
      caption,
      attachment,
    ]);
    expect(content[5]).toBe(attachment);
  });

  it('keeps the section for an empty message after an attachment', () => {
    const file: ContentBlock = { type: 'file', path: 'notes.txt' };
    expect(coalesceUpdateContent([[file], []])).toStrictEqual([
      { type: 'text', text: '2 updates, oldest first:' },
      { type: 'text', text: '--- 1 of 2 ---' },
      file,
      { type: 'text', text: '--- 2 of 2 ---' },
    ]);
  });
});
