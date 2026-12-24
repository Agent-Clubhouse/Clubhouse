import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AnnexPeerStatusReport } from './AnnexPeerStatusReport';
import { deferred, serveStatus, statusFixture } from './annexStatusFixtures.test-helper';

describe('peer status report', () => {
  it('only reads the intended peer when opened, labels its view and keeps debug permissions separate', async () => {
    const wire = statusFixture('Remote mini', true);
    wire.debug.allowed = false;
    const port = serveStatus({ local: vi.fn(), peer: vi.fn().mockResolvedValue(wire) });
    render(<AnnexPeerStatusReport peerId="peer-a" name="Laptop" generation="g" debug />);
    expect(port.peer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Read peer status' }));
    await waitFor(() => expect(screen.getByText(/Reporting computer: Remote mini/)).toBeInTheDocument());
    expect(port.peer).toHaveBeenCalledExactlyOnceWith('peer-a', true);
    expect(screen.getByText(/Reported by Laptop/)).toHaveTextContent('separate from this computer');
    expect(screen.getByRole('status')).toHaveTextContent('Reported by the peer at this read.');
    expect(screen.getByText(/This peer has not shared addresses/)).toBeInTheDocument();
    expect(screen.queryByTestId('annex-status-endpoint')).not.toBeInTheDocument();
    expect(port.local).not.toHaveBeenCalled();
  });

  it('retires a closed report and does not reuse its late payload on reopening', async () => {
    const first = deferred<unknown>(), next = deferred<unknown>();
    const port = serveStatus({ local: vi.fn(), peer: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise) });
    render(<AnnexPeerStatusReport peerId="peer-a" name="Laptop" generation="g" debug={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Read peer status' }));
    await waitFor(() => expect(port.peer).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Close peer report' }));
    fireEvent.click(screen.getByRole('button', { name: 'Read peer status' }));
    await waitFor(() => expect(port.peer).toHaveBeenCalledTimes(2));
    await act(async () => first.resolve(statusFixture('Retired report')));
    expect(screen.queryByText(/Retired report/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh peer report' })).toBeDisabled();
    await act(async () => next.reject(new Error('private remote error')));
    expect(screen.getByText(/Could not read this peer/)).toBeInTheDocument();
    expect(screen.queryByText(/private remote error/)).not.toBeInTheDocument();
    expect(port.peer).toHaveBeenCalledTimes(2);
  });
});
