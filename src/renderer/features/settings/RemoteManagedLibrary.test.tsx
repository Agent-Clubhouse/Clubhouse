import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteManagedLibrary } from './RemoteManagedLibrary';
import type { ManagedLibraryPage, ManagedLibraryQuery } from '../../../shared/remote-managed-library';
const token = 'a'.repeat(64);
function page(query: ManagedLibraryQuery): ManagedLibraryPage {
  const offset = query.offset ?? 0, total = query.kind === 'template' ? 1 : 30;
  return { version: 1, state: 'recorded', kind: query.kind, offset, selection: token, total, next: offset + 25 < total ? offset + 25 : null, payloadsVerified: false,
    rows: Array.from({ length: Math.min(25, total - offset) }, (_, n) => ({ id: `entry-${offset + n}`, kind: query.kind, name: `Recorded ${offset + n}`, description: 'Recorded description', revision: query.kind === 'template' ? null : 2, builtin: false, source: 'user' })) };
}
beforeEach(() => { window.clubhouse.annexClient.getManagedLibrary = vi.fn(async (_host, query) => page(query)); });
it('pages the original metadata selection, never asking for payloads or inventing usage counts', async () => {
  render(<RemoteManagedLibrary host="host" name="Desk" />);
  await screen.findByRole('list', { name: 'Blocks metadata on Desk' });
  expect(screen.getByText('Recorded entries 1–25 of 30.')).toBeInTheDocument(); expect(screen.queryByRole('textbox')).toBeNull(); expect(screen.queryByRole('switch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next library page' }));
  await screen.findByText('Recorded entries 26–30 of 30.');
  expect(window.clubhouse.annexClient.getManagedLibrary).toHaveBeenLastCalledWith('host', { kind: 'block', offset: 25, selection: token });
  expect(screen.queryByText('Recorded 0 (entry-0)')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Previous library page' }));
  await screen.findByText('Recorded entries 1–25 of 30.');
  expect(window.clubhouse.annexClient.getManagedLibrary).toHaveBeenLastCalledWith('host', { kind: 'block', offset: 0, selection: token });
});
it('shows templates without a numeric revision and starts a new selection when changing category', async () => {
  render(<RemoteManagedLibrary host="host" name="Desk" />); await screen.findByRole('list');
  fireEvent.change(screen.getByLabelText('Library category on Desk'), { target: { value: 'template' } });
  await screen.findByRole('list', { name: 'Templates metadata on Desk' }); expect(screen.getByText(/No recorded numeric revision/)).toBeInTheDocument();
  expect(window.clubhouse.annexClient.getManagedLibrary).toHaveBeenLastCalledWith('host', { kind: 'template' });
});
it('discards a changed selection rather than combining pages, and reload requires a new explicit read', async () => {
  render(<RemoteManagedLibrary host="host" name="Desk" />); await screen.findByRole('list');
  vi.mocked(window.clubhouse.annexClient.getManagedLibrary).mockResolvedValueOnce({ version: 1, state: 'unavailable', reason: 'changed' });
  fireEvent.click(screen.getByRole('button', { name: 'Next library page' }));
  await screen.findByText(/unavailable \(changed\)/); expect(screen.queryByRole('list')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Reload managed library on Desk' })); await screen.findByRole('list');
  expect(window.clubhouse.annexClient.getManagedLibrary).toHaveBeenLastCalledWith('host', { kind: 'block' });
});
it('discards a late reply after selecting another host', async () => {
  let release!: (v: ManagedLibraryPage) => void;
  vi.mocked(window.clubhouse.annexClient.getManagedLibrary).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = render(<RemoteManagedLibrary host="a" name="A" />); view.rerender(<RemoteManagedLibrary host="b" name="B" />);
  await screen.findByRole('list', { name: 'Blocks metadata on B' }); await act(async () => release(page({ kind: 'block' })));
  expect(screen.queryByRole('list', { name: 'Blocks metadata on A' })).toBeNull();
});
it.each(['older', 'malformed'])('keeps %s hosts unavailable without an empty-library or local fallback', async kind => {
  if (kind === 'older') vi.mocked(window.clubhouse.annexClient.getManagedLibrary).mockRejectedValue(new Error('404 PRIVATE'));
  else vi.mocked(window.clubhouse.annexClient.getManagedLibrary).mockResolvedValue({ private: 'PRIVATE' } as never);
  render(<RemoteManagedLibrary host="host" name="Desk" />); await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('Reading'));
  expect(screen.queryByRole('list')).toBeNull(); expect(document.body.textContent).not.toContain('PRIVATE');
});
