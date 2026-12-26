import { expect, it, vi } from 'vitest';
import { trackWindowDrag } from './window-drag';

it('forwards the original window events until stopped, leaving other drags alone', ({ onTestFinished }) => {
  const move = vi.fn(), up = vi.fn(), otherMove = vi.fn(), otherUp = vi.fn();
  const stop = trackWindowDrag(move, up);
  onTestFinished(stop);
  onTestFinished(trackWindowDrag(otherMove, otherUp));

  const motion = new MouseEvent('mousemove', { clientX: 21 });
  const release = new MouseEvent('mouseup', { clientX: 34 });
  window.dispatchEvent(motion);
  expect(move.mock.calls[0]?.[0]).toBe(motion);
  expect(up).not.toHaveBeenCalled();
  window.dispatchEvent(release);
  expect(up.mock.calls[0]?.[0]).toBe(release);

  stop();
  window.dispatchEvent(new MouseEvent('mousemove'));
  window.dispatchEvent(new MouseEvent('mouseup'));
  expect(move).toHaveBeenCalledOnce();
  expect(up).toHaveBeenCalledOnce();
  expect(otherMove).toHaveBeenCalledTimes(2);
  expect(otherUp).toHaveBeenCalledTimes(2);
});
