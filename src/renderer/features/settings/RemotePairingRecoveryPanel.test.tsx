import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Recovery } from './RemotePairingRecoveryPanel';
vi.mock('./AnnexPairingQr', () => ({ AnnexPairingQr: () => <div data-testid="secret-qr">Inert code</div> }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
function api() {
  const recoverPairing = vi.fn();
  Object.assign(window.clubhouse.annexClient, { recoverPairing });
  return recoverPairing;
}
const code = () => ({ version: 1, pairingUrl: 'inert fixture', pairingHosts: ['fixture.invalid'], port: 7443, expiresAt: Date.now() + 5000 });
it('does not read a code in the background and preserves explicit Allow pairing consent', async () => {
  const request = api(); request.mockResolvedValueOnce({ outcome: 'refused', reason: 'paused' }).mockResolvedValueOnce({ outcome: 'ready', code: code() });
  render(<Recovery host="host" name="Host" />); expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Show a new pairing code'));
  fireEvent.click(await screen.findByText('Allow pairing and show a new code'));
  expect(await screen.findByTestId('secret-qr')).toBeInTheDocument();
  expect(request.mock.calls.map(call => call[1].action)).toEqual(['show-code', 'allow-pairing']);
});
it('a retired selected-host component cannot reveal a late code in its replacement', async () => {
  const request = api(); let finish!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(<Recovery key="old" host="old" name="Old host" />);
  fireEvent.click(screen.getByText('Show a new pairing code'));
  view.rerender(<Recovery key="new" host="new" name="New host" />);
  finish({ outcome: 'ready', code: code() });
  await Promise.resolve(); expect(screen.queryByTestId('secret-qr')).not.toBeInTheDocument(); expect(request).toHaveBeenCalledTimes(1);
});
it('an uncertain response shows no code and disables retry', async () => {
  const request = api(); request.mockResolvedValue({ outcome: 'unconfirmed' });
  render(<Recovery host="host" name="Host" />); fireEvent.click(screen.getByText('Show a new pairing code'));
  await screen.findByText("The recovery code wasn't delivered. Open recovery again to get a new one.");
  expect(screen.getByText('Show a new pairing code')).toBeDisabled(); expect(screen.queryByTestId('secret-qr')).not.toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
});
it('erases an expired code without refreshing or issuing another request', async () => {
  vi.useFakeTimers();
  const request = api(); request.mockResolvedValue({ outcome: 'ready', code: code() });
  render(<Recovery host="host" name="Host" />);
  await act(async () => { fireEvent.click(screen.getByText('Show a new pairing code')); });
  expect(screen.getByTestId('secret-qr')).toBeInTheDocument();
  act(() => { vi.advanceTimersByTime(5000); });
  expect(screen.queryByTestId('secret-qr')).not.toBeInTheDocument(); expect(request).toHaveBeenCalledTimes(1);
});
