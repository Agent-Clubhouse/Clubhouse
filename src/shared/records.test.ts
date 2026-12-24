import { describe, expect, it } from 'vitest';
import { errorText } from './error-text';
import { definedFields, isPlainRecord, isRecord } from './records';

class Card { id = 1; }

describe('isRecord and isPlainRecord', () => {
  it.each([
    ['a literal', { a: 1 }, true, true],
    ['parsed JSON', JSON.parse('{"__proto__":{"x":1}}'), true, true],
    ['an object without a prototype', Object.create(null), true, true],
    ['an instance of a class', new Card(), true, false],
    ['an object made from another', Object.create({ a: 1 }), true, false],
    ['a date', new Date(0), true, false],
    ['a list', [{ a: 1 }], false, false],
    ['null', null, false, false],
    ['nothing', undefined, false, false],
    ['text', 'a', false, false],
    ['a function', () => ({}), false, false],
  ])('%s', (_name, value, record, plain) => {
    expect([isRecord(value), isPlainRecord(value)]).toEqual([record, plain]);
  });
});

describe('errorText', () => {
  it.each([
    [new TypeError('No such folder'), 'No such folder'],
    ['stopped', 'stopped'],
    [undefined, 'undefined'],
    [{ message: 'not an Error' }, '[object Object]'],
  ])('%s', (thrown, text) => {
    expect(errorText(thrown)).toBe(text);
  });
});

it('definedFields leaves out only what is undefined', () => {
  expect(Object.entries(definedFields({ a: undefined, b: null, c: 0, d: '', e: false }))).toEqual([['b', null], ['c', 0], ['d', ''], ['e', false]]);
});
