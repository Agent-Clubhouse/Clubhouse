import { fireEvent, render, screen } from '@testing-library/react';
import { ZoomableImagePreview } from './ZoomableImagePreview';

const src = 'data:image/png;base64,AQID';
const level = () => screen.getByLabelText('Zoom level').textContent;
const button = (name: string) => screen.getByRole('button', { name });

function show(width = 800, height = 600) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  render(<><textarea /><ZoomableImagePreview src={src} alt="Landscape" /></>);
  const viewport = screen.getByRole('group', { name: 'Image preview' });
  const img = screen.getByRole('img');
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 300));
  Object.defineProperties(img, { naturalWidth: { value: width }, naturalHeight: { value: height } });
  fireEvent.load(img);
  return { viewport, img };
}

it('fits in both directions, toggles actual size and resets without intercepting typing', () => {
  const { viewport, img } = show();
  expect(level()).toBe('Fit');
  expect(img).toHaveStyle({ width: '400px', height: '300px' });
  fireEvent.click(button('100%'));
  expect(img).toHaveStyle({ width: '800px', height: '600px' });
  fireEvent.click(button('Fit'));
  const input = screen.getByRole('textbox');
  for (const key of ['+', '-', '0']) expect(fireEvent.keyDown(input, { key })).toBe(true);
  expect(level()).toBe('Fit');
  viewport.focus();
  fireEvent.keyDown(viewport, { key: '+' });
  expect(level()).toBe('63%');
  fireEvent.keyDown(viewport, { key: '-' });
  expect(level()).toBe('50%');
  fireEvent.keyDown(viewport, { key: '0' });
  expect(level()).toBe('Fit');
  fireEvent.doubleClick(img, { clientX: 310, clientY: 220 });
  expect(level()).toBe('100%');
  expect(img.style.transform).toContain('translate(-100px, -50px)');
  fireEvent.doubleClick(img);
  expect(level()).toBe('Fit');
  expect(img.style.transform).toContain('translate(0px, 0px)');
});

it('double-clicks a small image to 200% and shows a decode failure cleanly', () => {
  const { img } = show(100, 100);
  fireEvent.doubleClick(img);
  expect(level()).toBe('200%');
  fireEvent.error(img);
  expect(screen.getByText('This image could not be displayed.')).toBeVisible();
  expect(button('Zoom in')).toBeDisabled();
});

it.each(['ctrlKey', 'metaKey'])('cancels only modified wheels (%s), keeps the focal pixel fixed and bounds zoom', key => {
  const { viewport, img } = show();
  const wheel = { clientX: 310, clientY: 220, deltaY: -Math.log(2) * 100, cancelable: true };
  expect(fireEvent.wheel(viewport, wheel)).toBe(true);
  expect(level()).toBe('Fit');
  expect(fireEvent.wheel(viewport, { ...wheel, [key]: true })).toBe(false);
  expect(level()).toBe('100%');
  expect(img.style.transform).toContain('translate(-100px, -50px)');
  fireEvent.wheel(viewport, { [key]: true, deltaY: -10000 });
  expect(level()).toBe('800%');
  expect(button('Zoom in')).toBeDisabled();
  fireEvent.wheel(viewport, { [key]: true, deltaY: 10000 });
  expect(level()).toBe('10%');
  expect(button('Zoom out')).toBeDisabled();
});

it('pans only when zoomed, clamps at the edges and ends on release or cancellation', () => {
  const { viewport, img } = show();
  const capture = vi.fn();
  const release = vi.fn();
  Object.assign(viewport, { setPointerCapture: capture, releasePointerCapture: release });
  const start = { pointerId: 4, button: 0, clientX: 100, clientY: 150 };
  fireEvent.pointerDown(viewport, start);
  expect(capture).not.toHaveBeenCalled();
  fireEvent.click(button('100%'));
  fireEvent.pointerDown(viewport, start);
  expect(capture).toHaveBeenCalledWith(4);
  fireEvent.pointerMove(viewport, { ...start, clientX: 2000, clientY: -400 });
  expect(img.style.transform).toContain('translate(200px, -150px)');
  fireEvent.pointerUp(viewport, start);
  expect(release).toHaveBeenCalledWith(4);
  fireEvent.pointerMove(viewport, start);
  expect(img.style.transform).toContain('translate(200px, -150px)');
  fireEvent.pointerDown(viewport, start);
  fireEvent.pointerCancel(viewport, start);
  fireEvent.pointerMove(viewport, { ...start, clientX: 0 });
  expect(img.style.transform).toContain('translate(200px, -150px)');
  fireEvent.click(button('Reset'));
  expect(img.style.transform).toContain('translate(0px, 0px)');
});
