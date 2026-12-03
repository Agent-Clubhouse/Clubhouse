import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HtmlPreviewPermissions } from './HtmlPreviewPermissions';
it('shows human choices and explicitly revokes one without granting another', async () => {
  const permissions = vi
    .fn()
    .mockResolvedValueOnce({ choices: [{ id: 'x', scope: 'file', label: '<report>.html', createdAt: 1 }] })
    .mockResolvedValue({ choices: [] });
  const revoke = vi.fn(async () => {}),
    allowRemote = vi.fn();
  window.clubhouse.htmlPreview = { permissions, revoke, allowRemote } as never;
  render(<HtmlPreviewPermissions />);
  expect(await screen.findByText('File: <report>.html')).toBeInTheDocument();
  expect(document.querySelector('report')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith('x'));
  expect(await screen.findByText('No remembered choices.')).toBeInTheDocument();
  expect(allowRemote).not.toHaveBeenCalled();
});
