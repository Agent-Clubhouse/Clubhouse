import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HtmlPreview } from './HtmlPreview';
import type { HtmlPreviewApi, HtmlPreviewState } from '../../shared/html-preview';
const state = (id = 'v1'): HtmlPreviewState => ({
  id,
  partition: 'html-preview-' + id,
  url: `https://${id}.invalid/bootstrap`,
  remote: false,
  state: 'starting',
  canRememberFile: true,
  canRememberProject: true,
  companionsAvailable: true,
});
let bridge: HtmlPreviewApi;
beforeEach(() => {
  bridge = {
    open: vi.fn(async () => state()),
    status: vi.fn(async () => state()),
    close: vi.fn(async () => {}),
    allowRemote: vi.fn(async () => ({ ...state(), remote: true })),
    fullView: vi.fn(async () => {}),
    permissions: vi.fn(async () => ({ choices: [] })),
    revoke: vi.fn(async () => {}),
  };
  window.clubhouse.htmlPreview = bridge;
});
it('renders only the registered guest URL; source never becomes app markup, srcdoc or a preload', async () => {
  const source = '<script>globalThis.attack=true</script><p>report</p>';
  render(<HtmlPreview content={source} identity="file" target={{ path: 'a.HTML' }} />);
  const guest = await screen.findByTestId('html-preview-guest');
  expect(screen.getByText('Local companion files available')).toBeVisible();
  expect(screen.getByText(/Isolated preview · Remote content blocked/)).toBeVisible();
  expect(guest.tagName).toBe('WEBVIEW');
  expect(guest).toHaveAttribute('src', state().url);
  expect(guest).toHaveAttribute('partition', state().partition);
  for (const attribute of ['srcdoc', 'preload', 'allowpopups', 'nodeintegration'])
    expect(guest).not.toHaveAttribute(attribute);
  expect(document.querySelector('iframe,script')).toBeNull();
  expect(screen.queryByText('report')).toBeNull();
  expect(bridge.open).toHaveBeenCalledWith({
    source,
    target: { path: 'a.HTML', root: undefined, projectId: undefined, agentId: undefined },
  });
  expect(bridge.allowRemote).not.toHaveBeenCalled();
  expect(bridge.fullView).not.toHaveBeenCalled();
});
it('makes remote consent one click, keeps the guest, and optional remembering requires a human selection', async () => {
  render(<HtmlPreview content="report" identity="file" target={{ path: 'a.html' }} />);
  const guest = await screen.findByTestId('html-preview-guest');
  expect(screen.getByLabelText('Remember remote content')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Remember remote content'), { target: { value: 'project' } });
  const load = screen.getByRole('button', { name: 'Load remote content' });
  expect(load).toHaveAttribute('data-kind', 'ghost');
  expect(screen.getByLabelText('Remember remote content')).toHaveClass('bg-surface-0', 'focus-ring');
  fireEvent.click(load);
  await waitFor(() => expect(bridge.allowRemote).toHaveBeenCalledWith('v1', 'project'));
  expect(screen.getByTestId('html-preview-guest')).toBe(guest);
  expect(await screen.findByText(/Isolated preview · Remote content allowed/)).toBeVisible();
});
it('resets per-view consent and closes the original session when changing files', async () => {
  vi.mocked(bridge.open).mockResolvedValueOnce(state('v1')).mockResolvedValueOnce(state('v2'));
  const { rerender, unmount } = render(<HtmlPreview content="a" identity="a" target={{ path: 'a.html' }} />);
  await screen.findByTestId('html-preview-guest');
  fireEvent.click(screen.getByRole('button', { name: 'Load remote content' }));
  await waitFor(() => expect(bridge.allowRemote).toHaveBeenCalledTimes(1));
  rerender(<HtmlPreview content="b" identity="b" target={{ path: 'b.htm' }} />);
  await waitFor(() => expect(bridge.open).toHaveBeenCalledTimes(2));
  expect(bridge.close).toHaveBeenCalledWith('v1');
  expect(screen.getByLabelText('Remember remote content')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Load remote content' })).toBeVisible();
  unmount();
  expect(bridge.close).toHaveBeenCalledWith('v2');
});
it('closes a late open after unmount', async () => {
  let release!: (value: HtmlPreviewState) => void;
  vi.mocked(bridge.open).mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const { unmount } = render(<HtmlPreview content="a" identity="a" target={{ path: 'a.html' }} />);
  unmount();
  await act(async () => release(state('late')));
  expect(bridge.close).toHaveBeenCalledWith('late');
});
it('keeps Source available and explains unavailable isolation without an iframe fallback', async () => {
  vi.mocked(bridge.open).mockResolvedValueOnce({
    ...state(),
    state: 'unavailable',
    reason: 'Memory accounting unavailable. Source remains available.',
    companionsAvailable: false,
  });
  render(<HtmlPreview content="a" identity="a" target={{ path: 'a.html' }} />);
  // The first status is "Preparing isolated HTML Preview…"; wait for the reason, not the first status (#4086).
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Memory accounting unavailable'));
  expect(screen.queryByTestId('html-preview-guest')).toBeNull();
  expect(screen.getByText('Local companion files unavailable')).toBeVisible();
  const open = screen.getByRole('button', { name: /Open in browser.*leaves sandbox/ });
  expect(open).toHaveAttribute('data-kind', 'quiet');
  expect(open).toHaveAccessibleDescription('Leaves sandbox — opens a temporary copy');
  fireEvent.click(open);
  await waitFor(() =>
    expect(bridge.fullView).toHaveBeenCalledWith({
      source: 'a',
      target: { path: 'a.html', root: undefined, projectId: undefined, agentId: undefined },
    }),
  );
});

it('skips re-renders on identical status polls and pauses polling while hidden', async () => {
  vi.useFakeTimers();
  const { Profiler } = await import('react');
  let renders = 0;
  render(
    <Profiler id="html-preview" onRender={() => { renders++; }}>
      <HtmlPreview content="report" identity="poll-dedup" target={{ path: 'a.html' }} />
    </Profiler>,
  );
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  renders = 0;
  vi.mocked(bridge.status).mockClear();

  // Identical polls do not trigger re-renders
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();
    });
  }
  expect(bridge.status).toHaveBeenCalledTimes(4);
  expect(renders).toBe(0);

  // Hidden tab pauses status polling until visible again
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  vi.mocked(bridge.status).mockClear();
  await act(async () => {
    vi.advanceTimersByTime(2500);
    await Promise.resolve();
  });
  expect(bridge.status).toHaveBeenCalledTimes(0);

  // Becoming visible polls immediately and applies genuine state changes
  vi.mocked(bridge.status).mockResolvedValueOnce({ ...state(), state: 'ready' });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(bridge.status).toHaveBeenCalledTimes(1);
  expect(renders).toBe(1);
  expect(screen.getByTestId('html-preview')).toHaveAttribute('data-html-preview-state', 'ready');
  vi.useRealTimers();
});
