/** Real received-preview classifier, panel and PreviewBody; only the native bridge/editor are inert. */
import { fireEvent, render, screen } from '@testing-library/react';
import { HandoffArtifactsPanel } from './HandoffArtifactsPanel';
import { readArtifactPreviewContent } from '../../../main/services/artifact-preview-content';
import type { HandoffArtifactOffer } from '../../../shared/handoff-artifacts';

vi.mock('../../plugins/builtin/canvas/ReadOnlyMonacoEditor', () => ({
  ReadOnlyMonacoEditor: ({ value }: { value: string }) => <pre data-testid="received-source">{value}</pre>,
}));
const machine = Array(32).fill('bb').join(':'), sender = Array(32).fill('aa').join(':');

async function open(name: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  const source = { name, size: bytes.length, reportedType: 'text' as const, current() {}, read: async (offset: number, length: number) => bytes.subarray(offset, offset + length) };
  const desktop = await readArtifactPreviewContent(source, 'desktop'), phone = await readArtifactPreviewContent(source, 'phone');
  const offer: HandoffArtifactOffer = { v: 1, kind: 'artifact', id: '11111111-1111-4111-8111-111111111111', createdAt: 1000, expiresAt: Date.now() + 60000,
    from: { machine: sender, actor: 'human', name: 'Sender' }, to: { machine }, state: 'verified',
    manifest: { v: 1, kind: 'artifact', manifest_sha256: 'a'.repeat(64), file: { name, size: bytes.length, sha256: 'b'.repeat(64) }, inspection: { detected: 'text', coverage: 'raw-text', archive: false } } };
  Object.assign(window.clubhouse.project, {
    listHandoffArtifactOffers: vi.fn().mockResolvedValue({ ok: true, value: [{ direction: 'received', offer }] }),
    previewHandoffArtifact: vi.fn().mockResolvedValue({ ok: true, value: { kind: 'preview', offer, preview: desktop } }),
  });
  render(<HandoffArtifactsPanel devices={[]} enabled />);
  fireEvent.click(await screen.findByRole('button', { name: 'Preview received file' }));
  await screen.findByTestId('received-artifact-preview');
  expect(phone.previewUnavailableReason).toBe(desktop.previewUnavailableReason); expect(phone.mimeType).toBe(desktop.mimeType); expect(phone.text).toBe(desktop.text); expect(phone.kind).toBe(desktop.kind);
  return screen.findByTestId('chat-file-preview-text');
}

it.each(['report.html', 'report.md', 'report.txt'])('keeps HTML-like %s text Source-only through the real PreviewBody', async name => {
  const text = '<table><tr><td>X</td></tr></table>\n\n# Report\n';
  const content = await open(name, text);
  expect(await screen.findByText(/Rendered HTML preview is unavailable/)).toBeInTheDocument();
  expect(screen.getByTestId('received-source').textContent).toBe(text);
  expect(content.querySelector('table, img, iframe, svg, script')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Markdown view' })).toBeNull();
});

it('keeps late HTML-like markup and image sources out of rendered Markdown', async () => {
  const text = '# Report\n\n' + 'Plain text\n'.repeat(2000) + '<img src="https://example.com/private.png">';
  const content = await open('report.markdown', text);
  expect(await screen.findByText(/Rendered HTML preview is unavailable/)).toBeInTheDocument();
  expect(screen.getByTestId('received-source').textContent).toBe(text); expect(content.querySelector('img')).toBeNull();
});

it.each(['report.md', 'report.markdown'])('keeps ordinary %s Markdown preview available', async name => {
  await open(name, '# Safe report\n\n**Text**\n');
  expect(await screen.findByRole('heading', { name: 'Safe report' })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Markdown view' })).toBeInTheDocument();
});

it.each(['report.svg', 'report.md'])('keeps SVG text in %s in the real Source editor', async name => {
  const text = '<svg xmlns="http://www.w3.org/2000/svg"><text>Original</text></svg>';
  const content = await open(name, text);
  expect(await screen.findByText(/Rendered HTML preview is unavailable/)).toBeInTheDocument();
  expect(screen.getByTestId('received-source').textContent).toBe(text);
  expect(content.querySelector('svg, img')).toBeNull();
});
