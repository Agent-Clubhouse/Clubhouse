import { describe, expect, it } from 'vitest';
import {
  allDifferent, closedRecord, copyFields, exactRecord, isBoolean, isFiniteNumber, isString, listOf, mapOf, matching, nullable, oneOf, oneOfText, openRecord, optional, text, whole, type Checked,
} from './shapes';

describe('single values', () => {
  it('tells text and true or false from everything else', () => {
    expect(['', 'a'].every(isString)).toBe(true);
    expect([undefined, null, 1, ['a'], Object('a')].some(isString)).toBe(false);
    expect([true, false].every(isBoolean)).toBe(true);
    expect([undefined, null, 0, 'true'].some(isBoolean)).toBe(false);
  });

  it('takes any number but NaN and the infinite ones', () => {
    expect([0, -1.5, 2 ** 60].every(isFiniteNumber)).toBe(true);
    expect([NaN, Infinity, '1', null, undefined, [1]].some(isFiniteNumber)).toBe(false);
  });

  it('bounds text at both ends', () => {
    const name = text(3, 1);
    expect(['a', 'abc'].every(name)).toBe(true);
    expect(['', 'abcd', undefined, ['a']].some(name)).toBe(false);
    expect(text(3)('')).toBe(true);
  });

  it('matches only text against a pattern', () => {
    const digits = matching(/^\d+$/);
    expect(digits('12')).toBe(true);
    expect(digits('x')).toBe(false);
    expect(digits(12)).toBe(false);
  });

  it('takes whole numbers in range', () => {
    const count = whole(0, 5);
    expect([0, -0, 5].every(count)).toBe(true);
    expect([-1, 6, 1.5, NaN, Infinity, '1', undefined].some(count)).toBe(false);
    expect(whole(0)(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(whole(0)(2 ** 53)).toBe(false);
    expect(whole(0, Infinity)(2 ** 53)).toBe(true);
  });

  it('takes only the listed choices', () => {
    const choice = oneOf<'a' | 1 | true>('a', 1, true);
    expect(['a', 1, true].every(choice)).toBe(true);
    expect(['b', '1', 'true', ['a'], undefined, null].some(choice)).toBe(false);
  });

  it('takes a choice as its text, also from a list of just that text', () => {
    const choice = oneOfText('a', 'b');
    expect(['a', 'b', ['a']].every(choice)).toBe(true);
    expect(['c', '', ['a', 'b'], [], { a: 1 }, undefined, null].some(choice)).toBe(false);
  });

  it('tells a missing value from null', () => {
    expect(optional(isString)(undefined)).toBe(true);
    expect(optional(isString)(null)).toBe(false);
    expect(nullable(isString)(null)).toBe(true);
    expect(nullable(isString)(undefined)).toBe(false);
    expect([optional(isString)(1), nullable(isString)(1)]).toEqual([false, false]);
  });
});

describe('listOf', () => {
  it('has rows that differ by what a caller names them by', () => {
    expect(allDifferent([{ id: 'a' }, { id: 'b' }], (row) => row.id)).toBe(true);
    expect(allDifferent([{ id: 'a' }, { id: 'a' }], (row) => row.id)).toBe(false);
  });

  it('checks each item and the length', () => {
    const names = listOf(isString, 2);
    expect([[], ['a'], ['a', 'a']].every(names)).toBe(true);
    expect([['a', 1], ['a', 'b', 'c'], [undefined], { length: 0 }, 'a'].some(names)).toBe(false);
  });

  it('gives a check the item alone, not its place in the list', () => {
    const atMost = (value: unknown, max = 10): value is number => typeof value === 'number' && value <= max;
    expect(listOf(atMost)([5, 5])).toBe(true);
  });
});

describe('mapOf', () => {
  it('checks every value under any name, and refuses lists', () => {
    const sizes = mapOf(whole(0));
    expect([{}, { a: 1, 'b c': 2 }].every(sizes)).toBe(true);
    expect([{ a: 1, b: '2' }, { a: undefined }, [1], [], null, undefined, 'a'].some(sizes)).toBe(false);
  });
});

const point = { x: whole(0), label: optional(text(5)) };

describe('records', () => {
  const all = { open: openRecord(point), closed: closedRecord(point), exact: exactRecord({ x: whole(0), y: whole(0) }) };

  it('need every field that is not optional', () => {
    expect([all.open, all.closed].every((check) => check({ x: 1 }) && check({ x: 1, label: 'a' }) && check({ x: 1, label: undefined }))).toBe(true);
    expect([all.open, all.closed].some((check) => check({}) || check({ x: -1 }) || check({ x: 1, label: 'too long' }) || check({ x: 1, label: null }))).toBe(false);
  });

  it('differ on fields that are not named', () => {
    expect(all.open({ x: 1, z: 1 })).toBe(true);
    expect(all.closed({ x: 1, z: 1 })).toBe(false);
    expect(all.exact({ x: 1, y: 1 })).toBe(true);
    expect(all.exact({ x: 1, y: 1, z: 1 })).toBe(false);
  });

  it('counts own fields when the number is exact, so an inherited one is short', () => {
    const inherited = Object.assign(Object.create({ y: 1 }), { x: 1 });
    expect(all.exact(inherited)).toBe(false);
    expect(closedRecord({ x: whole(0), y: whole(0) })(inherited)).toBe(true);
  });

  it('refuse lists, null and plain values', () => {
    for (const check of [openRecord({}), closedRecord({}), exactRecord({})]) {
      expect([[], null, undefined, 'a', 1].some(check)).toBe(false);
      expect(check({})).toBe(true);
    }
  });

  it('read fields once each, in the order written, up to the first that does not fit', () => {
    const read: string[] = [];
    const value = new Proxy({ a: 1, b: 'no', c: 1 }, { get: (target, key) => { read.push(String(key)); return Reflect.get(target, key); } });
    expect(closedRecord({ a: whole(0), b: whole(0), c: whole(0) })(value)).toBe(false);
    expect(read).toEqual(['a', 'b']);
  });

  it('nest, and give the type of what they admit', () => {
    const isLine = closedRecord({ kind: oneOf('line', 'curve'), points: listOf(closedRecord(point)), note: nullable(isString) });
    const line: Checked<typeof isLine> = { kind: 'line', points: [{ x: 1 }, { x: 2, label: 'b' }], note: null };
    expect(isLine(line)).toBe(true);
    const received: unknown = line;
    expect(isLine(received) ? received.points[1].label?.toUpperCase() : null).toBe('B');
    expect(isLine({ ...line, points: [{ x: 1, y: 1 }] })).toBe(false);
  });

  it('copy the described fields in the order written, without the undefined ones', () => {
    const received: { x: number; y: number; label?: string } = Object.assign({ label: undefined, y: 2, x: 1 }, { extra: true });
    const copy = copyFields({ x: whole(0), y: whole(0), label: optional(text(80)) }, received);
    expect(JSON.stringify(copy)).toBe('{"x":1,"y":2}');
    expect('label' in copy).toBe(false);
  });
});
