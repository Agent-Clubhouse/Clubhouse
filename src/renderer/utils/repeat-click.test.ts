import { expect, it, vi } from 'vitest';
import { isAnsweringKey, isRepeatClick, swallowHeldKey } from './repeat-click';

it('accepts keyboard activation and the first click, then rejects every further press', () => {
  expect([0, 1, 2, 3].map(detail => isRepeatClick({ detail }))).toEqual([false, false, true, true]);
});

it.each([
  ['Enter', 1], [' ', 1], ['Escape', 0], ['1', 0], ['Tab', 0], ['ArrowDown', 0],
] as const)('guards only held button activations (%j)', (key, cancellations) => {
  const preventDefault = vi.fn();
  swallowHeldKey({ key, repeat: false, preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  swallowHeldKey({ key, repeat: true, preventDefault });
  expect(preventDefault).toHaveBeenCalledTimes(cancellations);
});

it('recognizes card shortcuts, including both ends of the single-digit range', () => {
  for (const key of ['Enter', 'Escape', '1', '5', '9']) expect(isAnsweringKey(key), key).toBe(true);
  for (const key of [' ', '0', '10', ':', 'Tab', 'ArrowDown']) expect(isAnsweringKey(key), key).toBe(false);
});
