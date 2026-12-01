import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { SatelliteDisconnectedOverlay } from './SatelliteDisconnectedOverlay';

describe('SatelliteDisconnectedOverlay', () => {
  const mockRetry = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useAnnexClientStore.setState({ retry: mockRetry } as any);
  });

  it('renders disconnected message with satellite alias', () => {
    render(
      <SatelliteDisconnectedOverlay
        satelliteId="sat-1"
        satelliteAlias="My Laptop"
        satelliteState="disconnected"
      />,
    );

    expect(screen.getByTestId('satellite-disconnected-overlay')).toBeInTheDocument();
    expect(screen.getByText('Connection to My Laptop is not live')).toBeInTheDocument();
    expect(screen.getByText(/can't tell whether My Laptop is asleep, closed, out of date or out of reach/)).toBeInTheDocument();
  });

  it('shows retry button when disconnected', () => {
    render(
      <SatelliteDisconnectedOverlay
        satelliteId="sat-1"
        satelliteAlias="My Laptop"
        satelliteState="disconnected"
      />,
    );

    const retryButton = screen.getByTestId('satellite-retry-button');
    expect(retryButton).toBeInTheDocument();
    expect(retryButton).toHaveTextContent('Retry Connection');
  });

  it('calls retry with satellite ID when retry button is clicked', () => {
    render(
      <SatelliteDisconnectedOverlay
        satelliteId="sat-1"
        satelliteAlias="My Laptop"
        satelliteState="disconnected"
      />,
    );

    fireEvent.click(screen.getByTestId('satellite-retry-button'));
    expect(mockRetry).toHaveBeenCalledWith('sat-1');
  });

  it('shows reconnecting indicator when state is connecting', () => {
    render(
      <SatelliteDisconnectedOverlay
        satelliteId="sat-1"
        satelliteAlias="My Laptop"
        satelliteState="connecting"
      />,
    );

    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    expect(screen.getByText(/Attempting to reconnect/)).toBeInTheDocument();
    expect(screen.queryByTestId('satellite-retry-button')).not.toBeInTheDocument();
  });

  it('shows reconnecting indicator when state is discovering', () => {
    render(
      <SatelliteDisconnectedOverlay
        satelliteId="sat-1"
        satelliteAlias="My Laptop"
        satelliteState="discovering"
      />,
    );

    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    expect(screen.queryByTestId('satellite-retry-button')).not.toBeInTheDocument();
  });

  const withSatellite = (over: Record<string, unknown>) => useAnnexClientStore.setState({
    retry: mockRetry,
    satellites: [{ id: 'sat-1', fingerprint: 'sat-1', alias: 'My Laptop', state: 'disconnected', snapshot: null, lastError: null, ...over }],
  } as any);
  const problem = (code: string) => ({ code, message: '', action: '' });
  const overlay = () => render(<SatelliteDisconnectedOverlay satelliteId="sat-1" satelliteAlias="My Laptop" satelliteState="disconnected" />);

  it('says an unreachable host may be asleep, closed or elsewhere without choosing one', () => {
    withSatellite({ problem: problem('timeout') });
    overlay();
    expect(screen.getByTestId('satellite-availability-kind')).toHaveAttribute('data-kind', 'unreachable');
    expect(screen.getByText(/can't tell whether My Laptop is asleep, closed or on another network/)).toBeInTheDocument();
    expect(screen.getByTestId('satellite-retry-button')).toBeInTheDocument();
  });

  it('says a host that needs pairing again needs it, and offers settings instead of a retry that cannot work', () => {
    withSatellite({ needsPairing: true, problem: problem('removed-there') });
    overlay();
    expect(screen.getByTestId('satellite-availability-kind')).toHaveAttribute('data-kind', 'needs-pairing');
    expect(screen.getByText(/no longer paired/)).toBeInTheDocument();
    expect(screen.queryByTestId('satellite-retry-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('satellite-settings-button')).toHaveTextContent('Pair again');
  });

  it('says an out-of-date host needs an update and offers no button', () => {
    withSatellite({ problem: problem('incompatible-remote') });
    overlay();
    expect(screen.getByTestId('satellite-availability-kind')).toHaveAttribute('data-kind', 'update-needed');
    expect(screen.getByText(/Update Clubhouse on My Laptop/)).toBeInTheDocument();
    expect(screen.queryByTestId('satellite-retry-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('satellite-settings-button')).not.toBeInTheDocument();
  });

  it('says when the view behind the overlay was last received, and nothing when that is unknown', () => {
    withSatellite({ snapshot: { agents: {} }, snapshotAt: Date.UTC(2026, 11, 1, 12, 0, 0) });
    const view = overlay();
    expect(screen.getByTestId('satellite-snapshot-age')).toHaveTextContent(/last received/);
    view.unmount();
    withSatellite({ snapshot: { agents: {} } });
    overlay();
    expect(screen.queryByTestId('satellite-snapshot-age')).not.toBeInTheDocument();
  });
});
