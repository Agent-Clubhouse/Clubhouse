import { expect, it } from 'vitest';
import { stringifyWithExactIntegers } from './exact-json';
import { statTimeMilliseconds } from './exact-file-identity';

it('preserves legacy JSON bytes for exact, safely representable identity values', () => {
  const omitted: { omitted?: string } = { omitted: undefined };
  const old = { root: { real: 'fixture', dev: 42, ino: 123 }, nested: [null, 'kept', omitted], ordinary: 1.25 };
  const exact = { ...old, root: { ...old.root, dev: 42n, ino: 123n } };
  expect(stringifyWithExactIntegers(exact)).toBe(JSON.stringify(old));
});
it('keeps distinct synthetic high-bit identities distinct without Number or parse round trips', () => {
  expect(stringifyWithExactIntegers({ dev: 2n ** 60n })).toBe('{"dev":1152921504606846976}');
  expect(stringifyWithExactIntegers({ dev: 2n ** 60n + 1n })).toBe('{"dev":1152921504606846977}');
});
it('keeps timestamp DTOs numeric and retains sub-millisecond precision', () => {
  expect(statTimeMilliseconds(1_700_000_000_123_456_700n)).toBe(1_700_000_000_123 + 0.4567);
  expect(statTimeMilliseconds(-1_500_000n)).toBe(-1.5);
  expect(JSON.stringify({ mtimeMs: statTimeMilliseconds(1_500_000n) })).toBe('{"mtimeMs":1.5}');
});
