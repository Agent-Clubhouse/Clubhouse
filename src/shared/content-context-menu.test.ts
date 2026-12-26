import { describe, expect, it } from 'vitest';
import { isContentContextMenu } from './content-context-menu';

const menu = { editable: false };
const point = { x: 12, y: 3.5 };
const address = 'https://example.org/image.png';
const withImage = (image: unknown) => isContentContextMenu({ ...menu, image });

describe('isContentContextMenu', () => {
  it.each([null, undefined, false, 1, 'text', {}, { editable: 1 }, { editable: 'false' }])(
    'rejects %j without a boolean editable flag', value => {
      expect(isContentContextMenu(value)).toBe(false);
    },
  );

  it('accepts either editing mode and an optional boolean selection flag', () => {
    expect(isContentContextMenu(menu)).toBe(true);
    expect(isContentContextMenu({ editable: true, selection: false })).toBe(true);
    expect(isContentContextMenu({ ...menu, selection: true })).toBe(true);
    for (const selection of [0, 'true', null]) {
      expect(isContentContextMenu({ ...menu, selection })).toBe(false);
    }
  });

  it('rejects functions even when they carry all required fields', () => {
    expect(isContentContextMenu(Object.assign(() => true, menu))).toBe(false);
    expect(withImage(Object.assign(() => true, { address }))).toBe(false);
    expect(withImage({ point: Object.assign(() => true, point) })).toBe(false);
  });

  it.each(['link', 'path', 'image.address'])('bounds %s to one million characters', key => {
    const accepts = (text: unknown) => key === 'image.address'
      ? withImage({ address: text, point })
      : isContentContextMenu({ ...menu, [key]: text });
    expect(accepts('')).toBe(true);
    expect(accepts('x'.repeat(1_000_000))).toBe(true);
    expect(accepts('x'.repeat(1_000_001))).toBe(false);
    for (const invalid of [null, 42, { length: 5 }]) expect(accepts(invalid)).toBe(false);
  });

  it('accepts an image with a point, a non-empty address, or both', () => {
    expect(withImage({ point })).toBe(true);
    expect(withImage({ address })).toBe(true);
    expect(withImage({ point, address })).toBe(true);
    for (const invalid of [null, 'url', {}, { address: '' }]) expect(withImage(invalid)).toBe(false);
  });

  it('requires any supplied point to be valid even with an address', () => {
    for (const invalid of [null, false, 'text', {}, { x: 1 }, { y: 1 }]) {
      expect(withImage({ point: invalid, address })).toBe(false);
    }
  });

  it.each(['x', 'y'])('requires a finite numeric %s within the inclusive coordinate limits', axis => {
    const accepts = (value: unknown) => withImage({ point: { ...point, [axis]: value } });
    for (const value of [0, 0.001, 100_000]) expect(accepts(value)).toBe(true);
    for (const value of [-0.001, 100_000.001, NaN, Infinity, -Infinity, '3', null, true]) {
      expect(accepts(value)).toBe(false);
    }
  });
});
