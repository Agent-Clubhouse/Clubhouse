import { describe, expect, it } from 'vitest';
import { fieldOf, observeAnswer, observeEvents, toolAnswer } from './changes';

describe('reading an answer', () => {
  it('takes structured content first, then JSON in the first text', () => {
    expect(toolAnswer({ structuredContent: { n: 1 }, content: [{ type: 'text', text: '{"n":2}' }] })).toEqual({ n: 1 });
    expect(toolAnswer({ content: [{ type: 'text', text: '{"n":2}' }] })).toEqual({ n: 2 });
    expect(toolAnswer({ content: [{ type: 'text', text: 'plain' }] })).toBe('plain');
    expect(toolAnswer({ content: [{ type: 'text', text: '{"n":3}' }, { type: 'text', text: 'note' }] })).toEqual({ n: 3 });
  });

  it('follows own fields and list positions only', () => {
    expect(fieldOf({ data: { items: [{ id: 'x' }] } }, 'data.items.0.id')).toBe('x');
    expect(fieldOf({ a: null }, 'a')).toBeNull();
    for (const field of ['missing', 'constructor', '__proto__', 'data.length']) expect(() => fieldOf({ data: 'text' }, field)).toThrow('field to watch');
  });
});

describe('observeAnswer', () => {
  const first = observeAnswer(undefined, 'c', { a: 1, b: 2 }, '');
  it('remembers the first answer without waking', () => { expect(first.activity).toBe(false); });
  it('ignores the order of fields', () => { expect(observeAnswer(first.watch, 'c', { b: 2, a: 1 }, '').activity).toBe(false); });
  it('sees a change', () => { expect(observeAnswer(first.watch, 'c', { a: 1, b: 3 }, '').activity).toBe(true); });
  it('starts over for another check', () => { expect(observeAnswer(first.watch, 'other', { a: 9 }, '').activity).toBe(false); });
  it('keeps no answer', () => { expect(JSON.stringify(observeAnswer(undefined, 'c', { text: 'private words' }, '').watch)).not.toContain('private'); });
  it('counts a number only when it goes up', () => {
    const five = observeAnswer(undefined, 'c', { n: 5 }, 'n').watch;
    expect(observeAnswer(five, 'c', { n: 4 }, 'n').activity).toBe(false);
    expect(observeAnswer(five, 'c', { n: 6 }, 'n')).toMatchObject({ activity: true, data: { field: 'n', value: 6, previous: 5 } });
  });
});

describe('observeEvents', () => {
  it('takes the position first and tells each event once', () => {
    const start = observeEvents(undefined, 'c', { events: [{ eventId: '0' }], cursor: 'a' });
    expect(start.activity).toBe(false);
    const next = observeEvents(start.watch, 'c', { events: [{ eventId: '0' }, { eventId: '1' }, { eventId: '1' }], cursor: 'b' });
    expect(next).toMatchObject({ activity: true, data: [{ eventId: '1' }], watch: { cursor: 'b' } });
    expect(observeEvents(next.watch, 'c', { events: [{ eventId: '1' }], cursor: 'b' }).activity).toBe(false);
  });
});
