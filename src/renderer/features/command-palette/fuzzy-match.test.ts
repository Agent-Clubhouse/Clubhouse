import { describe, it, expect, vi } from 'vitest';
import { fuzzyMatch, fuzzyFilter } from './fuzzy-match';

describe('fuzzyMatch', () => {
  it('returns score 0 and empty matches for empty query', () => {
    expect(fuzzyMatch('', 'hello')).toEqual({ score: 0, matches: [] });
  });

  it('matches all characters in order', () => {
    const result = fuzzyMatch('abc', 'aXbXc');
    expect(result).not.toBeNull();
    expect(result!.matches).toEqual([0, 2, 4]);
  });

  it('returns null when query characters not all found', () => {
    expect(fuzzyMatch('xyz', 'hello')).toBeNull();
  });

  it('returns null for partial match', () => {
    expect(fuzzyMatch('abc', 'ab')).toBeNull();
  });

  it('is case insensitive', () => {
    const result = fuzzyMatch('ABC', 'abcdef');
    expect(result).not.toBeNull();
    expect(result!.matches).toEqual([0, 1, 2]);
  });

  it('gives higher score for consecutive matches', () => {
    const consecutive = fuzzyMatch('abc', 'abcdef')!;
    const spaced = fuzzyMatch('abc', 'aXbXcX')!;
    expect(consecutive.score).toBeGreaterThan(spaced.score);
    expect(fuzzyMatch('abc', 'abXcXX')!.score).toBeGreaterThan(spaced.score);
  });

  it('charges for the whole gap once more than one character is skipped', () => {
    const one = fuzzyMatch('ab', 'axb')!;
    expect(fuzzyMatch('ab', 'axxb')!.score).toBe(one.score - 4);
  });

  it.each([' ', '-', '_'])('rewards a %j boundary on both matching paths', (sep) => {
    expect(fuzzyMatch('ab', `x${sep}ab`)!.score).toBeGreaterThan(fuzzyMatch('ab', 'xxab')!.score);
    expect(fuzzyMatch('ab', `a${sep}b`)!.score).toBeGreaterThan(fuzzyMatch('ab', 'axb')!.score);
  });

  it('gives higher score for word-boundary matches', () => {
    const boundary = fuzzyMatch('dp', 'display-panel')!;
    const midWord = fuzzyMatch('dp', 'adapt')!;
    expect(boundary.score).toBeGreaterThan(midWord.score);
  });

  it('gives bonus for exact case match', () => {
    const exact = fuzzyMatch('A', 'Apple')!;
    const lower = fuzzyMatch('a', 'Apple')!;
    expect(exact.score).toBeGreaterThan(lower.score);
  });

  it('handles single character query', () => {
    const result = fuzzyMatch('a', 'abc');
    expect(result).not.toBeNull();
    expect(result!.matches).toEqual([0]);
  });

  it('matches at the end of string', () => {
    const result = fuzzyMatch('z', 'xyz');
    expect(result).not.toBeNull();
    expect(result!.matches).toEqual([2]);
  });

  it('handles query same length as target', () => {
    const result = fuzzyMatch('abc', 'abc');
    expect(result).not.toBeNull();
    expect(result!.matches).toEqual([0, 1, 2]);
  });

  it('handles hyphenated word boundaries', () => {
    const result = fuzzyMatch('ct', 'curious-tapir');
    expect(result).not.toBeNull();
    // "ct" is not a substring, so fuzzy path: c at 0, t at 8
    expect(result!.matches).toEqual([0, 8]);
  });

  it('handles underscore word boundaries', () => {
    const result = fuzzyMatch('sm', 'set_mode');
    expect(result).not.toBeNull();
    // "sm" is not a substring, so fuzzy path: s at 0, m at 4
    expect(result!.matches).toEqual([0, 4]);
  });

  // Substring match tests
  it('detects exact substring matches with contiguous indices', () => {
    const result = fuzzyMatch('set', 'Display Settings')!;
    expect(result).not.toBeNull();
    // "set" found as substring starting at index 8
    expect(result.matches).toEqual([8, 9, 10]);
  });

  it('gives higher score for prefix substring than mid-word substring', () => {
    const prefix = fuzzyMatch('dis', 'Display Settings')!;
    const midWord = fuzzyMatch('set', 'Display Settings')!;
    expect(prefix.score).toBeGreaterThan(midWord.score);
  });

  it('gives higher score for exact substring than scattered fuzzy match', () => {
    const substring = fuzzyMatch('log', 'Logging')!;
    const scattered = fuzzyMatch('log', 'Load Ongoing')!;
    expect(substring.score).toBeGreaterThan(scattered.score);
  });

  it('gives coverage bonus for query matching larger fraction of target', () => {
    const highCoverage = fuzzyMatch('about', 'About')!;
    const lowCoverage = fuzzyMatch('about', 'About Everything')!;
    expect(highCoverage.score).toBeGreaterThan(lowCoverage.score);
  });
});

describe('fuzzyFilter', () => {
  const items = [
    { id: 1, name: 'Display Settings' },
    { id: 2, name: 'Notification Settings' },
    { id: 3, name: 'About' },
    { id: 4, name: 'Logging' },
  ];

  const getLabel = (item: typeof items[0]) => item.name;

  it('returns all items with score 0 for empty query', () => {
    const result = fuzzyFilter(items, '', getLabel);
    expect(result).toHaveLength(4);
    expect(result.every((r) => r.score === 0)).toBe(true);
  });

  it('filters to matching items', () => {
    const result = fuzzyFilter(items, 'dis', getLabel);
    expect(result.map(({ item }) => item.name)).toEqual(['Display Settings']);
  });

  it('highlights the first occurrence even when a later one matches case exactly', () => {
    const result = fuzzyFilter(['Open OPEN'], 'OPEN', (label) => label);
    expect(result.map(({ matches }) => matches)).toEqual([[0, 1, 2, 3]]);
  });

  it('returns empty array when nothing matches', () => {
    const result = fuzzyFilter(items, 'zzz', getLabel);
    expect(result).toHaveLength(0);
  });

  it('sorts by score descending', () => {
    const result = fuzzyFilter([...items].reverse(), 'set', getLabel);
    expect(result.map(({ item }) => item.name)).toEqual(['Display Settings', 'Notification Settings']);
    expect(result[0].score).toBeGreaterThan(result[1].score);
  });

  it('uses the best matching keyword without highlighting the label', () => {
    const result = fuzzyFilter(
      items,
      'config',
      getLabel,
      (item) => item.name === 'Display Settings' ? ['ui', 'configuration', 'config', 'reconfigure'] : [],
    );
    expect(result).toEqual([
      { item: items[0], score: fuzzyMatch('config', 'config')!.score - 5, matches: [] },
    ]);
  });

  it('ranks Config above discounted keyword hits and keeps ties in input order', () => {
    const itemsWithKeywords = [
      { id: 2, name: 'Display' },
      { id: 1, name: 'Config' },
      { id: 3, name: 'About' },
    ];
    const result = fuzzyFilter(
      itemsWithKeywords,
      'config',
      (i) => i.name,
      () => ['config'],
    );
    expect(result.map((r) => r.item.name)).toEqual(['Config', 'Display', 'About']);
  });

  // Score threshold tests
  it('includes both prefix and midword single-letter matches', () => {
    const itemsForThreshold = [
      { id: 1, name: 'About' },
      { id: 2, name: 'Display Settings' },
    ];
    const result = fuzzyFilter(itemsForThreshold, 'a', (i) => i.name);
    expect(result.map(({ item, matches }) => [item.name, matches])).toEqual([
      ['About', [0]],
      ['Display Settings', [5]],
    ]);
  });

  it.each([
    { query: 'ag', at: 'xA1234G', below: 'xA123456g', cutoff: 12, matches: [1, 6] },
    { query: 'abc', at: 'xA12345B123456C', below: 'xA123456B1234567c', cutoff: 8, matches: [1, 7, 14] },
  ])('applies the raw cutoff for "$query" before discounting keywords', ({ query, at, below, cutoff, matches }) => {
    const keywords = vi.fn((label: string) => label === 'none' ? [below] : [at]);
    expect(fuzzyMatch(query, below)?.score).toBe(cutoff - 1);
    expect(fuzzyFilter(['none', below, at], query, (s) => s, keywords)).toEqual([
      { item: at, score: cutoff, matches },
      { item: below, score: cutoff - 5, matches: [] },
    ]);
    expect(keywords).not.toHaveBeenCalledWith(at);
  });

  it('keeps a prefix match and excludes a missing subsequence', () => {
    const testItems = [
      { id: 1, name: 'Agents' },    // 'ag' is prefix → strong
      { id: 2, name: 'Logging' },   // 'ag' is not present → no match
    ];
    const result = fuzzyFilter(testItems, 'ag', (i) => i.name);
    expect(result.length).toBe(1);
    expect(result[0].item.name).toBe('Agents');
  });
});
