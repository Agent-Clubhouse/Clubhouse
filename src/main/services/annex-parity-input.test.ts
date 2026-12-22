import { describe, expect, it } from 'vitest';
import { whileAuthorized } from './annex-parity-access';
import { bodyFields, cappedOk, decodeParityId, idFrom, queryValues } from './annex-parity-input';

/** What a route answers that reads its input with `read`. */
const answer = (read: () => unknown) => whileAuthorized(() => true, async () => ({ status: 200, body: read() }));
const refused = (error: string) => ({ status: 400, body: { error } });

describe('annex-parity-input', () => {
  it('decodes an id once, and refuses one that is broken or not allowed', async () => {
    expect(await answer(() => idFrom('proj%5Fa'))).toEqual({ status: 200, body: 'proj_a' });
    for (const raw of ['%E0%A4%A', '..%2Fetc', 'a%252Fb', '']) {
      expect(await answer(() => idFrom(raw))).toEqual(refused('invalid_id'));
      expect(decodeParityId(raw)).toBeNull();
    }
    expect(await answer(() => idFrom('b1', (id) => id === 'b2'))).toEqual(refused('invalid_id'));
  });

  it('takes a body with only the fields it knows', async () => {
    expect(await answer(() => bodyFields({ a: 1 }, ['a', 'b']))).toEqual({ status: 200, body: { a: 1 } });
    for (const raw of [undefined, null, 'a', [], ['a'], { a: 1, c: 2 }, JSON.parse('{"__proto__":1}'), new Date()]) {
      expect(await answer(() => bodyFields(raw, ['a', 'b']))).toEqual(refused('invalid_body'));
    }
  });

  it('takes each query value once', async () => {
    const read = (query: string) => answer(() => queryValues(new URLSearchParams(query), ['a', 'toString']));
    expect(await read('a=&toString=1')).toEqual({ status: 200, body: { a: '', toString: '1' } });
    expect(await read('')).toEqual({ status: 200, body: {} });
    for (const query of ['a=1&a=1', 'b=1', 'a=1&__proto__=1']) expect(await read(query)).toEqual(refused('invalid_query'));
  });

  it('measures an answer in bytes, not characters', () => {
    expect(cappedOk('éé', 6)).toEqual({ status: 200, body: 'éé' });
    expect(cappedOk('éé', 5)).toEqual({ status: 413, body: { error: 'response_too_large' } });
  });
});
