import { describe, expect, it } from 'vitest';
import { whileAuthorized } from './annex-parity-access';
import { bodyFields, cappedOk, countFrom, decodeParityId, emptyBody, idFrom, noLarger, okUnlessCut, pageFrom, pageOf, queryValues, roomIn } from './annex-parity-input';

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

  it('takes no body, or an empty one', async () => {
    for (const raw of [undefined, {}]) expect((await answer(() => emptyBody(raw))).status).toBe(200);
    const unreadable: unknown[] = [null, [], '', { a: 1 }];
    for (const raw of unreadable) expect(await answer(() => emptyBody(raw))).toEqual(refused('invalid_body'));
  });

  it('reads a whole number as it is normally written', async () => {
    for (const [raw, count] of [['0', 0], ['10', 10], ['100000000', 100_000_000], ['9007199254740991', Number.MAX_SAFE_INTEGER]] as const) {
      expect((await answer(() => countFrom(raw))).body).toBe(count);
    }
    expect((await answer(() => countFrom(undefined, 0))).body).toBe(0);
    for (const raw of [undefined, '', '01', '-1', '1.5', '1e3', ' 1', '1\n', '9007199254740992']) expect(await answer(() => countFrom(raw))).toEqual(refused('invalid_query'));
    expect(await answer(() => countFrom('', 5))).toEqual(refused('invalid_query'));
  });

  it('pages from the start and as far as allowed, unless told', async () => {
    expect((await answer(() => pageFrom({}, 50))).body).toEqual({ offset: 0, limit: 50 });
    expect((await answer(() => pageFrom({ offset: '3', limit: '50' }, 50))).body).toEqual({ offset: 3, limit: 50 });
    for (const limit of ['0', '51']) expect(await answer(() => pageFrom({ limit }, 50))).toEqual(refused('invalid_query'));
  });

  it('says where the next page starts, if there is one', () => {
    const all = ['a', 'b', 'c'];
    expect(pageOf(all, { offset: 0, limit: 2 })).toEqual({ items: ['a', 'b'], total: 3, offset: 0, next: 2 });
    expect(pageOf(all, { offset: 1, limit: 2 })).toEqual({ items: ['b', 'c'], total: 3, offset: 1, next: null });
    expect(pageOf(all, { offset: 9, limit: 2 })).toEqual({ items: [], total: 3, offset: 9, next: null });
  });

  it('takes from lists, in order, what fits in the room left', () => {
    const empty = { a: [], b: {} };
    const exact = roomIn(empty, Buffer.byteLength('{"a":["é","é",],"b":{"x":"é",}}'));
    expect([exact.take(['é', 'é']), exact.takeNamed({ x: 'é' }), exact.wasCut()]).toEqual([['é', 'é'], { x: 'é' }, false]);
    expect(roomIn({}, Buffer.byteLength('{"x":"é",}') - 1).takeNamed({ x: 'é' })).toEqual({});
    expect([exact.take(['é']), exact.wasCut()]).toEqual([[], true]);
    const short = roomIn(empty, Buffer.byteLength('{"a":["é","é"],"b":{}}'));
    expect([short.take(['é', 'é', '']), short.wasCut()]).toEqual([['é'], true]);
    const counted = roomIn([], 1000);
    expect([counted.take([1, 2], 2), counted.wasCut(), counted.takeNamed({ x: 1, y: 2 }, 1), counted.wasCut()]).toEqual([[1, 2], false, { x: 1 }, true]);
  });

  it('leaves out names that are traps without calling that a cut', () => {
    const { takeNamed, wasCut } = roomIn({}, 1000);
    expect(takeNamed(JSON.parse('{"__proto__":1,"constructor":1,"prototype":1,"x":1}'))).toEqual({ x: 1 });
    expect(wasCut()).toBe(false);
  });

  it('says that something was left out only when it was', () => {
    expect(okUnlessCut({ a: 1 }, false)).toEqual({ status: 200, body: { a: 1 } });
    expect(okUnlessCut({ a: 1 }, true)).toEqual({ status: 200, body: { a: 1, truncated: true } });
  });

  it('refuses a body that is too large', async () => {
    expect((await answer(() => noLarger('é', 4))).body).toBe('é');
    expect(await answer(() => noLarger('é', 3))).toEqual(refused('invalid_body'));
  });

  it('measures an answer in bytes, not characters', () => {
    expect(cappedOk('éé', 6)).toEqual({ status: 200, body: 'éé' });
    expect(cappedOk('éé', 5)).toEqual({ status: 413, body: { error: 'response_too_large' } });
  });
});
