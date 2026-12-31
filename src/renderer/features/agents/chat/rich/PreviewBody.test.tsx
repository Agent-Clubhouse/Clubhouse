import { fireEvent, render, screen } from '@testing-library/react';
import { PreviewBody } from './FileChips';
import { MarkdownPreview } from '../../../files/LazyMarkdownPreview';
import { useFilePreviewStore } from '../../../../stores/filePreviewStore';

beforeAll(() => MarkdownPreview.preload());

vi.mock('../../../../plugins/builtin/canvas/ReadOnlyMonacoEditor', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../plugins/builtin/canvas/ReadOnlyMonacoEditor')>(),
  ReadOnlyMonacoEditor: ({ value, reveal, onSave }: { value: string; reveal?: { line: number }; onSave?: unknown }) =>
    <pre data-testid="source" data-line={reveal?.line} data-save={!!onSave}>{value}</pre>,
}));

const text = '# Notes\r\n\r\n**Keep**  spaces\n';
const preview = { kind: 'text' as const, name: 'notes.md', text, size: text.length };

beforeEach(() => useFilePreviewStore.getState().close());
afterEach(() => useFilePreviewStore.getState().close());

it.each(['notes.md', 'notes.markdown', 'notes.mdx', 'NOTES.MD'])('defaults %s to Preview and preserves exact raw Source', (path) => {
  const { rerender } = render(<PreviewBody preview={preview} target={{ path }} />);
  expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('heading', { name: 'Notes' })).toBeInTheDocument();
  expect(screen.queryByTestId('source')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Source' }));
  expect(screen.getByTestId('source').textContent).toBe(text);
  expect(screen.getByTestId('source')).toHaveAttribute('data-save', 'false');
  rerender(<PreviewBody preview={{ ...preview }} target={{ path }} />);
  expect(screen.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByRole('heading', { name: 'Notes' })).toBeInTheDocument();
});

it('shows other text without a toggle', () => {
  render(<PreviewBody preview={preview} target={{ path: 'notes.txt' }} />);
  expect(screen.queryByRole('group', { name: 'Markdown view' })).toBeNull();
  expect(screen.getByTestId('source').textContent).toBe(text);
});

it('shows an unavailable preview for font bytes without trying to render them', () => {
  const font = { kind: 'other' as const, name: 'font.woff', mimeType: 'font/woff', size: 4, data: Uint8Array.of(119, 79, 70, 70) };
  render(<PreviewBody preview={font} target={{ path: 'font.woff' }} />);
  expect(screen.getByTestId('chat-file-preview-none')).toBeVisible();
  expect(screen.queryByText('Loading…')).toBeNull();
});

it('resets the mode for a different file', () => {
  const { rerender } = render(<PreviewBody preview={preview} target={{ path: 'first.md' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Source' }));
  rerender(<PreviewBody preview={preview} target={{ path: 'second.md' }} />);
  expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
});

it('starts a line target in Source and only shows its past-end note there', () => {
  render(<PreviewBody preview={preview} target={{ path: 'notes.md', line: 100 }} />);
  expect(screen.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('source')).toHaveAttribute('data-line', '100');
  expect(screen.getByTestId('chat-file-preview-note')).toHaveTextContent('Line 100 is past the end');
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByRole('heading', { name: 'Notes' })).toBeInTheDocument();
  expect(screen.queryByTestId('chat-file-preview-note')).toBeNull();
});

it('renders available truncated Markdown and keeps a truncation note in both modes', () => {
  render(<PreviewBody preview={{ ...preview, truncated: true }} target={{ path: 'notes.md', line: 100 }} showOpenHint={false} />);
  expect(screen.getByTestId('source').textContent).toBe(text);
  expect(screen.getByTestId('chat-file-preview-note').textContent).toMatch(/^Line 100 is past the first .* shown here\.$/);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByRole('heading', { name: 'Notes' })).toBeInTheDocument();
  expect(screen.getByTestId('chat-file-preview-note').textContent).toMatch(/^Showing the first /);
  expect(screen.getByTestId('chat-file-preview-note').textContent).not.toContain('Line 100');
});

it.each(['image', 'pdf', 'other'] as const)('shows no toggle for %s or unavailable previews', (kind) => {
  render(<PreviewBody preview={{ kind, name: 'file.md', size: 0, tooLarge: true }} target={{ path: 'file.md' }} />);
  expect(screen.queryByRole('group', { name: 'Markdown view' })).toBeNull();
  expect(screen.getByTestId('chat-file-preview-none')).toHaveTextContent('too large');
});

it.each([true, false])('blocks local images and safely handles links with allowLocalFiles=%s', (allowLocalFiles) => {
  const openExternal = vi.spyOn(window.clubhouse.app, 'openExternalUrl');
  const content = '[external](https://example.com) [local](/tmp/notes.md) [relative](next.md)\n\n![relative](./image.png) ![absolute](/tmp/image.png) ![file](file:///tmp/image.png) ![remote](https://example.com/image.png)\n\n<script>alert(1)</script>';
  const { container } = render(<PreviewBody preview={{ ...preview, text: content }} target={{ path: 'notes.md' }} allowLocalFiles={allowLocalFiles} />);
  expect(container.querySelector('script')).toBeNull();
  for (const name of ['relative', 'absolute', 'file']) expect(screen.getByAltText(name)).not.toHaveAttribute('src');
  expect(screen.getByAltText('remote')).toHaveAttribute('src', 'https://example.com/image.png');
  for (const name of ['external', 'relative', 'local']) {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    fireEvent(screen.getByRole('link', { name }), event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(openExternal).toHaveBeenCalledWith('https://example.com');
  expect(useFilePreviewStore.getState().target?.path ?? null).toBe(allowLocalFiles ? '/tmp/notes.md' : null);
});

it.each(['report.html', 'REPORT.HTM', 'Report.HtMl'])('preserves exact HTML Source and line targets for %s without executing it', path => {
  const source = '<!doctype html>\r\n<script>globalThis.htmlAttack = true</script>\n<p>é &amp; 漢  </p>\r\n';
  render(<PreviewBody allowHtmlPreview preview={{ ...preview, name: path, text: source }} target={{ path, line: 2, col: 3 }} />);
  expect(screen.getByRole('group', { name: 'HTML view' })).toBeInTheDocument();
  expect(screen.getByTestId('source').textContent).toBe(source); expect(screen.getByTestId('source')).toHaveAttribute('data-line', '2');
  expect(screen.getByTestId('source')).toHaveAttribute('data-save', 'false');
  expect(document.querySelector('script')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Source' })); expect(screen.getByTestId('source').textContent).toBe(source);
});

it('keeps HTML Source-only unless its caller opts into rendered previews', () => {
  const file = { ...preview, name: 'local.html', text: '<script>globalThis.attack=true</script><h1>Report</h1>' };
  const { rerender } = render(<PreviewBody preview={file} target={{ path: file.name }} />);
  expect(screen.getByTestId('source')).toHaveTextContent(file.text);
  expect(screen.queryByTestId('html-preview')).toBeNull();
  rerender(<PreviewBody allowHtmlPreview preview={file} target={{ path: file.name }} />);
  expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'HTML view' })).toBeInTheDocument();
  rerender(<PreviewBody allowHtmlPreview preview={{ ...file, previewUnavailableReason: 'html_preview_unavailable' }} target={{ path: file.name }} />);
  expect(screen.queryByTestId('html-preview')).toBeNull();
  expect(screen.queryByRole('group', { name: 'HTML view' })).toBeNull();
  expect(screen.getByTestId('source')).toHaveTextContent(file.text);
});

it('renders SVG bytes only as an image, resetting zoom on the next file', async () => {
  const data = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>attack()</script></svg>');
  const svg = { kind: 'image' as const, name: 'test.svg', size: data.length, mimeType: 'image/svg+xml', data };
  const { container, rerender } = render(<PreviewBody preview={svg} target={{ path: svg.name }} />);
  const img = await screen.findByTestId('chat-file-preview-image');
  expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/);
  expect(container.querySelector('script, object, iframe, embed, svg script')).toBeNull();
  Object.defineProperties(img, { naturalWidth: { value: 80 }, naturalHeight: { value: 40 } });
  fireEvent.load(img);
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  expect(screen.getByLabelText('Zoom level')).toHaveTextContent('125%');
  rerender(<PreviewBody preview={{ ...svg, name: 'next.svg' }} target={{ path: 'next.svg' }} />);
  expect(await screen.findByLabelText('Zoom level')).toHaveTextContent('Fit');
});

it('explains empty text instead of presenting a blank editor', () => {
  render(<PreviewBody preview={{ kind: 'text', name: 'empty', size: 0, text: '' }} target={{ path: 'empty' }} />);
  expect(screen.getByRole('status')).toHaveTextContent('This file is empty.');
});
