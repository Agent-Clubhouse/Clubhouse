import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Modal } from './Modal';
import { FilePreviewHost } from './FilePreviewHost';
import { FilePreviewRailWidth } from './FilePreviewPanel.layout';
import { useFilePreviewStore } from '../stores/filePreviewStore';

// Keep the preview component and routing real; Monaco/pdf.js need a browser engine.
vi.mock('../plugins/builtin/canvas/ReadOnlyMonacoEditor', async (importOriginal) => ({
  ...await importOriginal<typeof import('../plugins/builtin/canvas/ReadOnlyMonacoEditor')>(),
  ReadOnlyMonacoEditor: (props: { value: string; reveal?: { line: number; column?: number }; onSave?: unknown }) =>
    <div data-testid="readonly-editor" data-line={props.reveal?.line} data-column={props.reveal?.column} data-save={!!props.onSave}>{props.value}</div>,
}));
vi.mock('../features/agents/chat/rich/PdfPreview', () => ({ PdfPreview: () => <div>PDF pages</div> }));

const preview = vi.fn();
beforeEach(() => {
  localStorage.removeItem('clubhouse-file-preview-width');
  vi.stubGlobal('innerWidth', 1500);
  useFilePreviewStore.getState().close();
  window.clubhouse.file.preview = preview;
});
afterEach(() => {
  act(() => useFilePreviewStore.getState().close());
  localStorage.removeItem('clubhouse-file-preview-width');
  vi.unstubAllGlobals();
});

it('opens a scratch file in-app without a project, reveals the location and never edits the source', async () => {
  preview.mockResolvedValue({ path: '/resolved/notes.md', preview: { kind: 'text', size: 7, name: 'notes.md', text: '# Notes' } });
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('~/notes.md', 12, 5));
  expect(await screen.findByTestId('readonly-editor')).toHaveTextContent('# Notes');
  expect(preview).toHaveBeenCalledWith('~/notes.md');
  expect(screen.getByTestId('readonly-editor')).toHaveAttribute('data-line', '12');
  expect(screen.getByTestId('readonly-editor')).toHaveAttribute('data-column', '5');
  expect(screen.getByTestId('readonly-editor')).toHaveAttribute('data-save', 'false');
  expect(screen.getByText(/\/resolved\/notes.md/)).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'File preview' })).toHaveAttribute('data-testid', 'local-file-preview');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByTestId('local-file-preview')).toBeNull();
});

it('never displays a previous file while the next file is loading or after a late response', async () => {
  let first!: (value: unknown) => void;
  let second!: (value: unknown) => void;
  preview.mockImplementationOnce(() => new Promise((resolve) => { first = resolve; }))
    .mockImplementationOnce(() => new Promise((resolve) => { second = resolve; }));
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('/scratch/first.txt'));
  act(() => useFilePreviewStore.getState().open('/scratch/second.txt'));
  await act(async () => first({ path: '/scratch/first.txt', preview: { kind: 'text', name: 'first.txt', size: 5, text: 'first' } }));
  expect(screen.queryByTestId('readonly-editor')).toBeNull();
  await act(async () => second({ path: '/scratch/second.txt', preview: { kind: 'text', name: 'second.txt', size: 6, text: 'second' } }));
  expect(screen.getByTestId('readonly-editor')).toHaveTextContent('second');
});

it('shows the actual preview failure and does not open an empty editor', async () => {
  preview.mockRejectedValue(new Error('That file is not available'));
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('/scratch/unavailable.txt'));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('That file is not available'));
  expect(screen.queryByTestId('readonly-editor')).toBeNull();
});

it('opts a local HTML file into the isolated rendered preview', async () => {
  preview.mockResolvedValue({ path: '/scratch/report.html', preview: { kind: 'text', size: 15, name: 'report.html', text: '<h1>Report</h1>' } });
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('/scratch/report.html'));
  expect(await screen.findByTestId('html-preview')).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'HTML view' })).toBeInTheDocument();
  expect(screen.queryByTestId('readonly-editor')).toBeNull();
});

it.each([
  ['file:///workspace/%2Eclubhouse/alias/report.html', undefined],
  ['/resolved/report.html', '.clubhouse-dev/alias/report.html'],
  ['/resolved/report.html', '%2Eclubhouse/alias/report.html#bad%zz'],
  ['/resolved/report.html', encodeURIComponent('file:///workspace/%2Eclubhouse-dev/alias/report.html')],
])('forwards the original selection with canonical HTML file %s', async (storePath, selectedPath) => {
  const path = '/resolved/report.html';
  const text = '<h1>Report</h1>';
  const openHtml = vi.spyOn(window.clubhouse.htmlPreview, 'open');
  preview.mockResolvedValue({ path, preview: { kind: 'text', size: text.length, name: 'report.html', text } });
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open(storePath, undefined, undefined, undefined, selectedPath));
  await waitFor(() => expect(openHtml).toHaveBeenCalledWith({
    source: text, target: { path, selectedPath: selectedPath ?? storePath, root: undefined, projectId: undefined, agentId: undefined },
  }));
  expect(preview).toHaveBeenCalledWith(storePath);
  expect(screen.getByTitle(path)).toBeVisible();
});

it('reads a remote chat\'s file from its host, never this computer, with no rendered HTML (#4668)', async () => {
  const readFilePreview = vi.fn(async () => ({ kind: 'text' as const, size: 15, name: 'report.html', text: '<h1>Report</h1>' }));
  Object.assign(window.clubhouse.chat, { readFilePreview });
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('/host/report.html', 3, undefined, 'remote||sat||agent'));
  expect(await screen.findByTestId('readonly-editor')).toHaveTextContent('<h1>Report</h1>');
  expect(readFilePreview).toHaveBeenCalledWith('remote||sat||agent', '/host/report.html');
  expect(preview).not.toHaveBeenCalled();
  expect(screen.getByText('(Read-only, on the other computer)')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Open|Show in/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy text' })).toBeInTheDocument();
  expect(screen.queryByTestId('html-preview')).toBeNull();
  expect(screen.queryByRole('group', { name: 'HTML view' })).toBeNull();
});

const open = async () => {
  preview.mockResolvedValue({ path: '/resolved/sample.txt', preview: { kind: 'text', name: 'sample.txt', size: 3, text: 'abc' } });
  act(() => useFilePreviewStore.getState().open('~/sample.txt'));
  return screen.findByTestId('readonly-editor');
};

it('clamps the keyboard splitter, remembers its width across openings and resets to the default', async () => {
  localStorage.setItem('clubhouse-file-preview-width', 'Infinity');
  render(<FilePreviewHost />);
  await open();
  const divider = screen.getByRole('separator', { name: 'Resize file preview' });
  expect(divider).toHaveAttribute('aria-orientation', 'vertical');
  expect(divider).toHaveAttribute('aria-valuenow', '512');
  fireEvent.keyDown(divider, { key: 'End' });
  expect(divider).toHaveAttribute('aria-valuenow', divider.getAttribute('aria-valuemax'));
  expect(Number(divider.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(1500 * 0.68);
  fireEvent.keyDown(divider, { key: 'Home' });
  fireEvent.keyDown(divider, { key: 'ArrowRight' });
  expect(divider).toHaveAttribute('aria-valuenow', '320');
  fireEvent.keyDown(divider, { key: 'ArrowLeft' });
  expect(screen.getByTestId('local-file-preview')).toHaveStyle({ width: '340px' });
  fireEvent.keyDown(divider, { key: 'Escape' });
  await open();
  expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '340');
  fireEvent.doubleClick(screen.getByRole('separator'));
  expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '512');
});

it('keeps the same document across the drawer breakpoint, traps Tab only there and dismisses on the backdrop', async () => {
  render(<FilePreviewHost />);
  const editor = await open();
  const changeWidth = (width: number) => {
    vi.stubGlobal('innerWidth', width);
    fireEvent.resize(window);
  };
  changeWidth(800);
  const drawer = screen.getByRole('dialog', { name: 'File preview' });
  expect(drawer).toHaveAttribute('aria-modal', 'true');
  expect(screen.queryByRole('separator')).toBeNull();
  const close = screen.getByRole('button', { name: 'Close' });
  close.focus();
  fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
  expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
  changeWidth(1500);
  expect(screen.getByRole('region')).toBe(drawer);
  expect(screen.getByTestId('readonly-editor')).toBe(editor);
  expect(preview).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('file-preview-backdrop')).toBeNull();
  changeWidth(800);
  fireEvent.click(screen.getByTestId('file-preview-backdrop'));
  expect(screen.queryByTestId('local-file-preview')).toBeNull();
});

it('leaves room for the rail in the drawer and accounts for it while dragging the docked splitter', async () => {
  render(<FilePreviewRailWidth.Provider value={40}><FilePreviewHost /></FilePreviewRailWidth.Provider>);
  await open();
  const divider = screen.getByRole('separator');
  Object.assign(divider, { hasPointerCapture: () => true });
  fireEvent.pointerMove(divider, { pointerId: 2, clientX: 980 });
  expect(divider).toHaveAttribute('aria-valuenow', '480');
  vi.stubGlobal('innerWidth', 800);
  fireEvent.resize(window);
  expect(screen.getByRole('dialog', { name: 'File preview' })).toHaveStyle({ right: '40px' });
});

it.each([800, 1500])('lets a dialog above the preview handle Escape first at %ipx', async width => {
  vi.stubGlobal('innerWidth', width);
  const dismiss = vi.fn();
  const view = (modal: boolean) => <><FilePreviewHost /><Modal open={modal} title="Settings" onClose={dismiss}>Settings</Modal></>;
  const { rerender } = render(view(false));
  await open();
  rerender(view(true));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(screen.getByTestId('local-file-preview')).toBeInTheDocument();
  rerender(view(false));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByTestId('local-file-preview')).toBeNull();
});

it('does not take focus or Escape away from the composer', async () => {
  render(<><textarea aria-label="Composer" /><FilePreviewHost /></>);
  const compose = screen.getByRole('textbox');
  compose.focus();
  await open();
  expect(compose).toHaveFocus();
  expect(fireEvent.keyDown(compose, { key: 'Escape' })).toBe(true);
  expect(screen.getByTestId('local-file-preview')).toBeInTheDocument();
});

it('uses only the resolved local path for sanctioned actions and handles denied access without fallback', async () => {
  const file = window.clubhouse.file;
  const show = vi.spyOn(file, 'showInFolder');
  const edit = vi.spyOn(file, 'openInEditor').mockRejectedValue(new Error('Access denied: path "/resolved/sample.txt" is outside allowed project directories'));
  const write = vi.spyOn(file, 'write');
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(<FilePreviewHost />);
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Copy text' }));
  expect(await screen.findByText('Text copied')).toBeVisible();
  expect(writeText).toHaveBeenCalledWith('abc');
  fireEvent.click(screen.getByRole('button', { name: /Show in/ }));
  expect(show).toHaveBeenCalledWith('/resolved/sample.txt');
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(edit).toHaveBeenCalledWith('/resolved/sample.txt');
  expect(await screen.findByRole('status')).toHaveTextContent('unavailable outside allowed folders');
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { kind: 'text', text: 'part', truncated: true },
  { kind: 'video', tooLarge: true },
  { kind: 'zip', entries: [], entryCount: 0 },
])('never offers to download a partial or omitted $kind payload', async partial => {
  preview.mockResolvedValue({ path: '/partial', preview: { ...partial, name: 'partial', size: 10 } });
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('/partial'));
  expect(await screen.findByRole('button', { name: 'Copy path' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
});

it('downloads only the remote snapshot, using a basename without a local path or write operation', async () => {
  const read = vi.spyOn(window.clubhouse.chat, 'readFilePreview').mockResolvedValue({
    kind: 'image', name: '../../other\\report.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]), size: 3,
  });
  const write = vi.spyOn(window.clubhouse.file, 'write');
  const create = vi.fn(() => 'blob:test');
  const revoke = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
  let name: string | undefined;
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    name = this.download;
  });
  render(<FilePreviewHost />);
  act(() => useFilePreviewStore.getState().open('/host/report.png', undefined, undefined, 'remote||sat||agent'));
  const save = await screen.findByRole('button', { name: 'Download' });
  vi.useFakeTimers();
  try {
    fireEvent.click(save);
    expect(name).toBe('report.png');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ size: 3, type: 'application/octet-stream' }));
    expect(click).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledWith('blob:test');
    expect(read).toHaveBeenCalledOnce();
    expect(preview).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the splitter usable when storage is unavailable and commits a drag on capture loss', async () => {
  const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  render(<FilePreviewHost popout />);
  await open();
  const divider = screen.getByRole('separator');
  expect(get).toHaveBeenCalledWith('clubhouse-file-preview-width');
  const capture = vi.fn();
  const release = vi.fn();
  Object.assign(divider, { setPointerCapture: capture, releasePointerCapture: release, hasPointerCapture: () => true });
  fireEvent.pointerDown(divider, { pointerId: 2, button: 0 });
  expect(capture).toHaveBeenCalledWith(2);
  fireEvent.pointerMove(divider, { pointerId: 2, clientX: 820 });
  expect(divider).toHaveAttribute('aria-valuenow', '680');
  expect(set).not.toHaveBeenCalled();
  fireEvent.pointerUp(divider, { pointerId: 2 });
  expect(release).toHaveBeenCalledWith(2);
  fireEvent.lostPointerCapture(divider, { pointerId: 2 });
  expect(set).toHaveBeenCalledWith('clubhouse-file-preview-width', '680');
  fireEvent.keyDown(divider, { key: 'End' });
  expect(divider).toHaveAttribute('aria-valuenow', '1020');
});

it.each([800, 1500])('keeps focus in the preview when the link that opened the next file goes away at %ipx', async width => {
  vi.stubGlobal('innerWidth', width);
  render(<FilePreviewHost />);
  await open();
  const inside = screen.getByRole('button', { name: 'Copy text' });
  inside.focus();
  act(() => useFilePreviewStore.getState().open('~/next.txt'));
  expect(inside).not.toBeInTheDocument();
  expect(screen.getByTestId('local-file-preview')).toHaveFocus();
  await screen.findByTestId('readonly-editor');
});

it('keeps Tab inside a pop-out drawer, which has no rail', async () => {
  vi.stubGlobal('innerWidth', 800);
  render(<><button type="button">Behind</button><FilePreviewHost popout /></>);
  await open();
  const drawer = screen.getByRole('dialog', { name: 'File preview' });
  expect(drawer).toHaveFocus();
  expect(drawer).not.toHaveAttribute('aria-owns');
  const last = screen.getByRole('button', { name: 'Open' });
  fireEvent.keyDown(drawer, { key: 'Tab', shiftKey: true });
  expect(last).toHaveFocus();
  fireEvent.keyDown(last, { key: 'Tab' });
  expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
});
