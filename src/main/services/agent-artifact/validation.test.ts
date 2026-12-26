import { describe, expect, it } from 'vitest';
import { AGENT_ARTIFACT_LIMITS, artifactJson, artifactKey, artifactOperation } from './validation';

const bounds = /^agent-artifact:bounds$/;
const badValue = /^agent-artifact:value$/;
const badKey = /^agent-artifact:key$/;
const badEnvelope = /^agent-artifact:envelope$/;
const forbidden = ['__proto__', 'constructor', 'prototype'];

function nested(depth: number): unknown {
  let value: unknown = null;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

it('freezes the wire and admission limits', () => {
  expect(Object.isFrozen(AGENT_ARTIFACT_LIMITS)).toBe(true);
  expect(AGENT_ARTIFACT_LIMITS).toStrictEqual({
    key: 256, value: 262144, envelope: 524288, depth: 32,
    nodes: 16384, burst: 64, concurrent: 8, subscribers: 16,
  });
});

describe('artifactJson values', () => {
  it('admits finite JSON primitives and dense nested containers', () => {
    const record = Object.assign(Object.create(null), { name: '世界', active: false });
    expect(() => artifactJson([null, true, false, 0, -0, -1.5, '', '🚀', { record }])).not.toThrow();
  });

  it('rejects non-JSON primitives even inside a record', () => {
    for (const value of [undefined, NaN, Infinity, -Infinity, 1n, Symbol('id'), () => 1]) {
      expect(() => artifactJson({ value }), String(value)).toThrow(badValue);
    }
  });

  it('rejects objects with non-plain prototypes', () => {
    class Entry { name = 'a'; }
    for (const value of [new Date(0), new Map(), /text/, new Entry(), Object.create({ inherited: 1 })]) {
      expect(() => artifactJson(value)).toThrow(badValue);
    }
  });

  it('permits shared branches but rejects cycles on the active path', () => {
    const leaf = { items: [1, 2] };
    expect(() => artifactJson({ left: leaf, right: [leaf, leaf.items] })).not.toThrow();

    const record: Record<string, unknown> = {};
    record.self = record;
    const list: unknown[] = [];
    list.push(list);
    expect(() => artifactJson(record)).toThrow(badValue);
    expect(() => artifactJson({ list })).toThrow(badValue);
  });

  it.each(forbidden)('rejects an own %s property even without a prototype', name => {
    const record = Object.defineProperty(Object.create(null), name, { enumerable: true, value: 1 });
    expect(() => artifactJson(record)).toThrow(badValue);
  });

  it('rejects symbol and hidden keys, and does not invoke accessors', () => {
    const hidden = Object.defineProperty({}, 'hidden', { value: 1 });
    const getter = { get property() { throw new Error('unexpected read'); } };
    const setter = { set property(_value: number) { throw new Error('unexpected write'); } };
    for (const record of [{ [Symbol('key')]: 1 }, hidden, getter, setter]) {
      expect(() => artifactJson(record)).toThrow(badValue);
    }
    // An accessor is invalid on the parent itself, before descending to a child.
    expect(() => artifactJson(getter, 100, 0)).toThrow(badValue);
  });

  it('validates length as an ordinary field on records', () => {
    expect(() => artifactJson({ length: 2 })).not.toThrow();
    expect(() => artifactJson({ length: Infinity })).toThrow(badValue);
  });

  it('rejects holes and extra own properties on arrays', () => {
    expect(() => artifactJson(new Array(1))).toThrow(badValue);
    expect(() => artifactJson(Object.assign([1], { label: 'extra' }))).toThrow(badValue);
    expect(() => artifactJson(Object.assign([1], { [Symbol('extra')]: 2 }))).toThrow(badValue);
    // The largest unsigned 32-bit integer is a property name, not an array index.
    expect(() => artifactJson(Object.assign([1], { '4294967295': 2 }))).toThrow(badValue);
  });

  it('requires canonical indices even if a named key balances a hole', () => {
    for (const key of ['01', 'x0', '1x']) {
      const array = Object.assign(new Array(1), { [key]: 1 });
      expect(() => artifactJson(array), key).toThrow(badValue);
    }
  });
});

describe('artifactJson bounds', () => {
  it.each<[string, unknown, number]>([
    ['null', null, 5],
    ['true', true, 5],
    ['false', false, 5],
    ['a finite number', -1.5, 32],
    ['a quoted UTF-8 string', 'é🚀', 8],
    ['escaped text', '\n"', 6],
    ['an empty container', {}, 2],
    // Two bytes per container, plus each quoted key and two bytes of punctuation.
    ['a multibyte key and string', { é: 'x' }, 11],
    ['an escaped key', { '\n': true }, 13],
    ['an array with index "0"', [null], 12],
  ])('charges the exact budget for %s', (_label, value, bytes) => {
    expect(() => artifactJson(value, bytes)).not.toThrow();
    expect(() => artifactJson(value, bytes - 1)).toThrow(bounds);
  });

  it('rejects both overlong raw strings and escaped strings that exceed the cap', () => {
    expect(() => artifactJson('abc', 2)).toThrow(bounds);
    expect(() => artifactJson('\0', 7)).toThrow(bounds);
    expect(() => artifactJson('a'.repeat(262142))).not.toThrow();
    expect(() => artifactJson('a'.repeat(262143))).toThrow(bounds);
  });

  it('starts at depth zero and includes the deepest permitted leaf', () => {
    expect(() => artifactJson(null, 5, 0)).not.toThrow();
    expect(() => artifactJson([null], 100, 0)).toThrow(bounds);
    expect(() => artifactJson(nested(32))).not.toThrow();
    expect(() => artifactJson(nested(33))).toThrow(bounds);
  });

  it('counts the root and every child across nested arrays', () => {
    const children = Array(16383).fill(null);
    expect(() => artifactJson(children)).not.toThrow();
    // The inner array is legal by itself. Wrapping it adds node 16,385.
    expect(() => artifactJson([children])).toThrow(bounds);
  });

  it('checks array length before density, then bounds the own key count including length', () => {
    expect(() => artifactJson(new Array(16384))).toThrow(badValue);
    expect(() => artifactJson(new Array(16385))).toThrow(bounds);
    // 16,385 own keys. Reject before inspecting even the first invalid entry.
    expect(() => artifactJson(Array(16384).fill(undefined))).toThrow(bounds);
  });
});

describe('artifactKey', () => {
  it('requires strings and permits the empty string only when explicitly enabled', () => {
    for (const key of [null, undefined, 1, false, {}, ['key']]) {
      expect(() => artifactKey(key)).toThrow(badKey);
      expect(() => artifactKey(key, true)).toThrow(badKey);
    }
    expect(() => artifactKey('')).toThrow(badKey);
    expect(() => artifactKey('', false)).toThrow(badKey);
    expect(() => artifactKey('', true)).not.toThrow();
  });

  it('limits raw UTF-8 to 256 bytes without JSON quoting', () => {
    for (const key of ['x'.repeat(256), 'é'.repeat(128)]) {
      expect(() => artifactKey(key)).not.toThrow();
      expect(() => artifactKey(key + 'a')).toThrow(badKey);
    }
  });

  it.each(forbidden)('refuses the exact reserved name %s', key => {
    expect(() => artifactKey(key)).toThrow(badKey);
    expect(() => artifactKey(key, true)).toThrow(badKey);
    expect(() => artifactKey(key + '-1')).not.toThrow();
  });
});

describe('artifactOperation', () => {
  it('accepts all six closed operation shapes, including list options independently', () => {
    for (const input of [
      { op: 'get', key: 'a' }, { op: 'delete', key: 'b' }, { op: 'set', key: 'c', value: [true] },
      { op: 'list', prefix: '' }, { op: 'list', prefix: '', cursor: '' },
      { op: 'list', prefix: 'a', limit: 1 }, { op: 'list', prefix: 'a', cursor: 'ab', limit: 128 },
      { op: 'subscribe' }, { op: 'unsubscribe' },
    ]) expect(() => artifactOperation(input), JSON.stringify(input)).not.toThrow();
  });

  it('requires a record with exactly the own fields for its operation', () => {
    for (const input of [
      null, false, 1, 'get', [], {}, { op: 'unknown' },
      { op: 'get' }, { op: 'get', other: 'a' }, { op: 'delete', key: 'b', extra: 1 },
      { op: 'set', key: 'a' }, { op: 'set', key: 'a', other: 1 },
      { op: 'list' }, { op: 'list', key: '' }, { op: 'list', prefix: '', extra: 1 },
      { op: 'subscribe', key: 'a' }, { op: 'unsubscribe', cursor: 'a' },
    ]) expect(() => artifactOperation(input), JSON.stringify(input)).toThrow(badEnvelope);
  });

  it('validates keys, list prefixes and cursors after checking the shape', () => {
    for (const input of [
      { op: 'get', key: '' }, { op: 'delete', key: 'constructor' }, { op: 'set', key: 1, value: true },
      { op: 'list', prefix: 'prototype' }, { op: 'list', prefix: '', cursor: 'x'.repeat(257) },
    ]) expect(() => artifactOperation(input)).toThrow(badKey);
  });

  it('requires integer list limits from 1 through 128 without coercion', () => {
    for (const limit of [0, 129, 1.5, '10', null, true, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => artifactOperation({ op: 'list', prefix: '', limit })).toThrow(bounds);
    }
    // Non-finite numbers fail wire validation before the list-specific range check.
    expect(() => artifactOperation({ op: 'list', prefix: '', limit: NaN })).toThrow(badValue);
  });

  it('checks the whole envelope before dispatch, with 524288 bytes and 34 levels', () => {
    const unknownOp = (value: unknown) => ({ op: 'bad', value });
    // 2 braces, "op" + 2, "bad", "value" + 2, and the string quotes cost 24 bytes.
    expect(() => artifactOperation(unknownOp('a'.repeat(524288 - 24)))).toThrow(badEnvelope);
    expect(() => artifactOperation(unknownOp('a'.repeat(524288 - 23)))).toThrow(bounds);
    expect(() => artifactOperation(unknownOp(nested(33)))).toThrow(badEnvelope);
    expect(() => artifactOperation(unknownOp(nested(34)))).toThrow(bounds);
  });

  it('enforces the smaller value budget and depth independently for set', () => {
    const set = (value: unknown) => artifactOperation({ op: 'set', key: 'k', value });
    expect(() => set('x'.repeat(262142))).not.toThrow();
    expect(() => set('x'.repeat(262143))).toThrow(bounds);
    expect(() => set(nested(32))).not.toThrow();
    expect(() => set(nested(33))).toThrow(bounds);
  });
});
