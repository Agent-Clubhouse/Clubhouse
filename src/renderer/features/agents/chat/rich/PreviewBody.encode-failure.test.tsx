import { act, render, screen } from '@testing-library/react';
import { PreviewBody } from './FileChips';
import { dataUrlOf } from './media';

vi.mock('./media', async (importOriginal) => ({
  ...await importOriginal<typeof import('./media')>(),
  dataUrlOf: vi.fn(),
}));

/** dataUrlOf calls the test settles by hand, in call order. */
function pendingEncodes() {
  const calls: Array<{ resolve: (url: string) => void; reject: (err: Error) => void }> = [];
  vi.mocked(dataUrlOf).mockImplementation(() => new Promise<string>((resolve, reject) => { calls.push({ resolve, reject }); }));
  return calls;
}

const image = (name: string) => ({ kind: 'image' as const, name, mimeType: 'image/png', data: new Uint8Array([1, 2, 3]), size: 3 });

it.each([
  ['image', { kind: 'image' as const, mimeType: 'image/png' }],
  ['audio', { kind: 'audio' as const, mimeType: 'audio/mpeg' }],
  ['video', { kind: 'video' as const, mimeType: 'video/mp4' }],
])('shows a fixed message, not Loading, when a %s preview will not encode', async (_label, media) => {
  vi.mocked(dataUrlOf).mockRejectedValue(new Error('synthetic encode failure'));
  render(<PreviewBody preview={{ ...media, name: 'clip', data: new Uint8Array([1, 2, 3]), size: 3 }} target={{ path: 'clip' }} />);
  expect(await screen.findByTestId('chat-file-preview-unavailable')).toHaveTextContent("This file can't be previewed here.");
  expect(screen.queryByText('Loading…')).toBeNull();
  expect(document.body.textContent).not.toContain('synthetic encode failure');
});

it('ignores a failure that arrives after the preview changed, and keeps the newer one', async () => {
  const encodes = pendingEncodes();
  const { rerender } = render(<PreviewBody preview={image('a.png')} target={{ path: 'shot.png' }} identity="shot" />);
  expect(encodes).toHaveLength(1);
  // Same identity, new bytes: the same body re-encodes, and the first result is stale.
  rerender(<PreviewBody preview={image('a.png')} target={{ path: 'shot.png' }} identity="shot" />);
  expect(encodes).toHaveLength(2);
  await act(async () => { encodes[0].reject(new Error('synthetic encode failure')); });
  expect(screen.getByText('Loading…')).toBeInTheDocument();
  expect(screen.queryByTestId('chat-file-preview-unavailable')).toBeNull();
  await act(async () => { encodes[1].resolve('data:image/png;base64,AQID'); });
  expect(screen.getByTestId('chat-file-preview-image')).toHaveAttribute('src', 'data:image/png;base64,AQID');
  expect(screen.queryByTestId('chat-file-preview-unavailable')).toBeNull();
});

it.each([
  ['image', { kind: 'image' as const, mimeType: 'image/png' }],
  ['audio', { kind: 'audio' as const, mimeType: 'audio/mpeg' }],
  ['video', { kind: 'video' as const, mimeType: 'video/mp4' }],
])('replaces a shown %s preview with the fixed message when its reloaded bytes will not encode', async (label, media) => {
  const encodes = pendingEncodes();
  const preview = () => ({ ...media, name: 'clip', data: new Uint8Array([1, 2, 3]), size: 3 });
  const { rerender } = render(<PreviewBody preview={preview()} target={{ path: 'clip' }} identity="clip" />);
  await act(async () => { encodes[0].resolve(`data:${media.mimeType};base64,AQID`); });
  expect(screen.getByTestId(`chat-file-preview-${label}`)).toBeInTheDocument();
  rerender(<PreviewBody preview={preview()} target={{ path: 'clip' }} identity="clip" />);
  // The old one stays up while the new bytes encode.
  expect(screen.getByTestId(`chat-file-preview-${label}`)).toBeInTheDocument();
  await act(async () => { encodes[1].reject(new Error('synthetic encode failure')); });
  expect(screen.getByTestId('chat-file-preview-unavailable')).toHaveTextContent("This file can't be previewed here.");
  expect(screen.queryByTestId(`chat-file-preview-${label}`)).toBeNull();
});

it('keeps the newer preview on screen when an older encode fails after it', async () => {
  const encodes = pendingEncodes();
  const { rerender } = render(<PreviewBody preview={image('a.png')} target={{ path: 'shot.png' }} identity="shot" />);
  rerender(<PreviewBody preview={image('a.png')} target={{ path: 'shot.png' }} identity="shot" />);
  await act(async () => { encodes[1].resolve('data:image/png;base64,AQID'); });
  await act(async () => { encodes[0].reject(new Error('synthetic encode failure')); });
  expect(screen.getByTestId('chat-file-preview-image')).toHaveAttribute('src', 'data:image/png;base64,AQID');
  expect(screen.queryByTestId('chat-file-preview-unavailable')).toBeNull();
});

it('updates nothing when the failure arrives after the preview closed', async () => {
  const encodes = pendingEncodes();
  const consoleError = vi.spyOn(console, 'error');
  const { unmount } = render(<PreviewBody preview={image('a.png')} target={{ path: 'shot.png' }} />);
  unmount();
  await act(async () => { encodes[0].reject(new Error('synthetic encode failure')); });
  expect(consoleError).not.toHaveBeenCalled();
  expect(screen.queryByTestId('chat-file-preview-unavailable')).toBeNull();
});
