import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ShowMenu } from './ShowMenu';
import type { SatelliteConnection } from '../../stores/annexClientStore';

vi.mock('../telemetry', () => ({ holdChromeSurface: () => undefined }));

const sat = (over: Partial<SatelliteConnection>): SatelliteConnection => ({
  id: 'mini', alias: 'Mini', icon: 'computer', color: 'indigo', fingerprint: 'fp-mini', state: 'disconnected', host: '', mainPort: 0, pairingPort: 0,
  snapshot: null, lastError: null, ...over,
});
const problem = (code: NonNullable<SatelliteConnection['problem']>['code']) => ({ code, message: '', action: '' });

function open(satellite: SatelliteConnection) {
  const onRetry = vi.fn(), onAnnexSettings = vi.fn();
  render(<ShowMenu satellites={[satellite]} show="all" needsByHost={{}} onShow={vi.fn()} onRetry={onRetry} onAnnexSettings={onAnnexSettings} />);
  fireEvent.click(screen.getByTestId('show-menu'));
  return { onRetry, onAnnexSettings };
}

describe('ShowMenu host states', () => {
  it('offers Reconnect for an offline host with an unreachable reason', () => {
    const { onRetry } = open(sat({ problem: problem('timeout') }));
    expect(screen.getByTestId('show-mini')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByTestId('show-retry-mini'));
    expect(onRetry).toHaveBeenCalledOnce();
  });
  it('shows a host that needs pairing as such, with Pair again instead of a Reconnect that cannot work', () => {
    const { onRetry, onAnnexSettings } = open(sat({ needsPairing: true, problem: problem('removed-there') }));
    expect(screen.getByTestId('show-mini')).toHaveTextContent('Needs pairing');
    expect(screen.getByTestId('show-mini')).not.toHaveTextContent('Offline');
    expect(screen.queryByTestId('show-retry-mini')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('show-repair-mini'));
    expect(onAnnexSettings).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });
  it('shows an out-of-date host as needing an update, with no action that cannot help', () => {
    open(sat({ problem: problem('incompatible-remote') }));
    expect(screen.getByTestId('show-mini')).toHaveTextContent('Needs update');
    expect(screen.queryByTestId('show-retry-mini')).not.toBeInTheDocument();
    expect(screen.queryByTestId('show-repair-mini')).not.toBeInTheDocument();
  });
  it('shows a host with no reason on record as Offline with Reconnect', () => {
    open(sat({}));
    expect(screen.getByTestId('show-mini')).toHaveTextContent('Offline');
    expect(screen.getByTestId('show-retry-mini')).toBeInTheDocument();
  });
  it('shows a connecting host with no action', () => {
    open(sat({ state: 'connecting' }));
    expect(screen.getByTestId('show-mini')).toHaveTextContent('Connecting…');
    expect(screen.queryByTestId('show-retry-mini')).not.toBeInTheDocument();
  });
});
