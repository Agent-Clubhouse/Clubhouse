import { expect, it } from 'vitest';
import { lineDiff, lineDiffTooLarge } from './line-diff';

it('prefers a deletion when two longest matches are equally good', () => {
  expect(lineDiff('a\nb', 'b\na')).toEqual([
    { kind: 'theirs', text: 'a' },
    { kind: 'same', text: 'b' },
    { kind: 'yours', text: 'a' },
  ]);
});

it('keeps blank lines, carriage returns and repeated boundary lines intact', () => {
  expect(lineDiff('x\nx\r\nx\n', 'x\nx\nx\n')).toEqual([
    { kind: 'same', text: 'x' },
    { kind: 'theirs', text: 'x\r' },
    { kind: 'yours', text: 'x' },
    { kind: 'same', text: 'x' },
    { kind: 'same', text: '' },
  ]);
  expect(lineDiff('', '')).toEqual([{ kind: 'same', text: '' }]);
});

it('keeps the later matching line when a repeated pair is replaced', () => {
  expect(lineDiff('a\nb\na\nb', 'c\na')).toEqual([
    { kind: 'theirs', text: 'a' },
    { kind: 'theirs', text: 'b' },
    { kind: 'yours', text: 'c' },
    { kind: 'same', text: 'a' },
    { kind: 'theirs', text: 'b' },
  ]);
});

it('reserves the common suffix before matching an inserted duplicate', () => {
  expect(lineDiff('end', 'start\nend\nend')).toEqual([
    { kind: 'yours', text: 'start' },
    { kind: 'yours', text: 'end' },
    { kind: 'same', text: 'end' },
  ]);
});

it('retains an internal match longer than 255 lines', () => {
  const shared = Array.from({ length: 256 }, (_, i) => String(i));
  const text = (edge: string) => [edge, ...shared, edge].join('\n');
  const diff = lineDiff(text('left'), text('right'));
  expect(diff.filter(line => line.kind === 'same').map(line => line.text)).toEqual(shared);
});

it('handles one-sided changes between a shared prefix and suffix', () => {
  const short = 'start\nend', long = 'start\nadded\nend';
  for (const [a, b, kind] of [[short, long, 'yours'], [long, short, 'theirs']]) {
    expect(lineDiffTooLarge(a, b)).toBe(false);
    expect(lineDiff(a, b)).toEqual([
      { kind: 'same', text: 'start' },
      { kind, text: 'added' },
      { kind: 'same', text: 'end' },
    ]);
  }
});

it('matches exactly two million inner pairs and falls back above that limit', () => {
  const lines = (value: string, size: number) => ['head', value, 'anchor', ...new Array<string>(size - 2).fill(value), 'tail'].join('\n');
  const theirs = lines('a', 1000);
  const atLimit = lines('b', 2000);
  const overLimit = lines('b', 2001);
  expect(lineDiffTooLarge(theirs, atLimit)).toBe(false);
  expect(lineDiff(theirs, atLimit).filter(line => line.kind === 'same').map(line => line.text))
    .toEqual(['head', 'anchor', 'tail']);

  expect(lineDiffTooLarge(theirs, overLimit)).toBe(true);
  const fallback = lineDiff(theirs, overLimit);
  expect(fallback.filter(line => line.kind === 'same').map(line => line.text)).toEqual(['head', 'tail']);
  expect(fallback.slice(1, 1001).every(line => line.kind === 'theirs')).toBe(true);
  expect(fallback.slice(1001, -1).every(line => line.kind === 'yours')).toBe(true);
  expect(fallback.filter(line => line.kind !== 'yours').map(line => line.text).join('\n')).toBe(theirs);
  expect(fallback.filter(line => line.kind !== 'theirs').map(line => line.text).join('\n')).toBe(overLimit);
});
