import { describe, expect, it } from 'vitest';
import type { TokenUsage } from './chat';
import { addTokenUsage, readClaudeUsage, readCodexUsage, tokenCount } from './provider-usage';

describe('provider token usage', () => {
  const cases: Array<{ name: string; read: typeof readClaudeUsage; record: unknown; expected: TokenUsage | undefined }> = [
    { name: 'full Claude record', read: readClaudeUsage, record: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 7, output_tokens: 5 }, expected: { input: 107, cachedInput: 90, cacheWrite: 7, output: 5 } },
    { name: 'Claude cache-only record', read: readClaudeUsage, record: { cache_read_input_tokens: 7, cache_creation_input_tokens: 2 }, expected: { cachedInput: 7, cacheWrite: 2 } },
    { name: 'Claude output-only record', read: readClaudeUsage, record: { output_tokens: 3 }, expected: { output: 3 } },
    { name: 'reported Claude zero', read: readClaudeUsage, record: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }, expected: { input: 0, output: 0, cachedInput: 0 } },
    { name: 'Codex cached input is already included', read: readCodexUsage, record: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 5, output_tokens: 20 }, expected: { input: 100, cachedInput: 60, cacheWrite: 5, output: 20 } },
    { name: 'Codex reasoning is part of output', read: readCodexUsage, record: { output_tokens: 20, reasoning_output_tokens: 8 }, expected: { output: 20, reasoning: 8 } },
    { name: 'Codex reasoning-only record', read: readCodexUsage, record: { reasoning_output_tokens: 8 }, expected: { reasoning: 8 } },
    { name: 'Codex cache-only record', read: readCodexUsage, record: { cached_input_tokens: 7, cache_write_input_tokens: 2 }, expected: { cachedInput: 7, cacheWrite: 2 } },
    { name: 'non-numeric Claude fields', read: readClaudeUsage, record: { input_tokens: '10', output_tokens: null }, expected: undefined },
    { name: 'negative Claude input does not make a total', read: readClaudeUsage, record: { input_tokens: -1, cache_read_input_tokens: 7, output_tokens: 1 }, expected: { cachedInput: 7, output: 1 } },
    { name: 'invalid Codex counts', read: readCodexUsage, record: { input_tokens: -1, cached_input_tokens: Infinity, output_tokens: NaN, reasoning_output_tokens: '8' }, expected: undefined },
    { name: 'missing record', read: readClaudeUsage, record: undefined, expected: undefined },
    { name: 'array is not a record', read: readCodexUsage, record: [], expected: undefined },
  ];
  it.each(cases)('$name', ({ read, record, expected }) => {
    expect(read(record)).toEqual(expected);
  });

  it.each([undefined, null, '1', NaN, Infinity, -Infinity, -1])('leaves an invalid count unknown (%s)', value => {
    expect(tokenCount(value)).toBeUndefined();
  });

  it('keeps finite non-negative counts, including a reported zero', () => {
    for (const value of [0, 0.5, 10]) expect(tokenCount(value)).toBe(value);
  });

  it('adds only reported figures without mutating the records or inventing a total', () => {
    const a = Object.freeze({ input: 0, cachedInput: 7, reasoning: 2 });
    const b = Object.freeze({ output: 3, cachedInput: 0, cacheWrite: 1 });
    expect(addTokenUsage(a, b)).toEqual({ input: 0, output: 3, cachedInput: 7, cacheWrite: 1, reasoning: 2 });
    expect(addTokenUsage({}, {})).toEqual({});
    expect(addTokenUsage({ total: 10 }, { total: 0 })).toEqual({ total: 10 });
  });
});
