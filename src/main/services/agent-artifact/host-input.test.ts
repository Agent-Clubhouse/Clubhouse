import { describe, expect, it } from 'vitest';
import { artifactHostInput } from './host-input';
describe('trusted artifact input envelopes', () => {
  it('accepts only bounded closed pointer and key envelopes', () => {
    for (const input of [{ type: 'click', x: 0, y: 2047 }, { type: 'wheel', x: 1, y: 2, deltaX: -2048, deltaY: 10 }, { type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] }, { type: 'char', keyCode: 'é', modifiers: [] as string[] }]) expect(artifactHostInput(input)).toEqual(input);
  });
  it.each([
    {}, { type: 'execute', code: 'alert(1)' }, { type: 'click', x: -1, y: 0 }, { type: 'click', x: 2048, y: 0 },
    { type: 'click', x: 1.5, y: 0 }, { type: 'click', x: NaN, y: 0 }, { type: 'click', x: 0, y: 0, agentId: 'foreign' },
    { type: 'wheel', x: 0, y: 0, deltaX: Infinity, deltaY: 0 }, { type: 'wheel', x: 0, y: 0, deltaX: 0, deltaY: 2049 },
    { type: 'keyDown', keyCode: 'Enter', modifiers: ['unknown'] }, { type: 'char', keyCode: 'long', modifiers: [] as string[] },
    { type: 'keyUp', keyCode: '\n', modifiers: [] as string[] },
  ])('refuses invalid input %#', input => { expect(() => artifactHostInput(input)).toThrow(); });
});
