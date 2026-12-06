import { fireEvent, render, screen } from '@testing-library/react';
import { AnnexPeerStatusSummary, AnnexStatusSection } from './AnnexStatusSection';
import { duplexStatus, presentAnnexStatus } from './annexStatusPresentation';
import { statusFixture } from './annexStatusFixtures.test-helper';

describe('Annex status presentation', () => {
  it('keeps basic state/version/duplex visible with addresses and retained health behind debug', () => {
    const observation = { snapshot: presentAnnexStatus(statusFixture('Mini', true)), checkedAt: 1, stale: false };
    const onDebug = vi.fn(), onRefresh = vi.fn();
    const view = render(<><AnnexStatusSection observation={observation} debug={false} pending={false} error={false} onDebug={onDebug} onRefresh={onRefresh} />
      <AnnexPeerStatusSummary peerId="peer-a" observation={observation} debug={false} /></>);
    expect(screen.getByText(/Server Off · Client On · Network Off/)).toBeInTheDocument();
    expect(screen.getByText(/Version 1.2.2/)).toBeInTheDocument();
    expect(screen.getByText('Duplex: Negotiated.')).toBeInTheDocument();
    expect(screen.getByText('Protocol mismatch')).toBeInTheDocument();
    expect(screen.getByText('Different app version')).toBeInTheDocument();
    expect(screen.getByText('Feature missing: subscribe')).toBeInTheDocument();
    expect(screen.getByText(/Recent connection instability/)).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(/192.0.2.15|7443|3 reconnects|handshake timeouts/);
    expect(screen.queryByText(/newer|older/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Show Annex link debug details' }));
    expect(onDebug).toHaveBeenCalledExactlyOnceWith(true);
    expect(onRefresh).not.toHaveBeenCalled();
    view.rerender(<AnnexPeerStatusSummary peerId="peer-a" observation={observation} debug />);
    expect(screen.getByTestId('annex-status-endpoint')).toHaveTextContent('192.0.2.15:7443');
    expect(view.container).toHaveTextContent('3 reconnects');
    expect(view.container).toHaveTextContent('Limited sample');
  });

  it('respects the reporting host debug gate, and removes sensitive fields again when hidden', () => {
    const wire = statusFixture('Mini', true);
    wire.debug.allowed = false;
    const observation = { snapshot: presentAnnexStatus(wire), checkedAt: 1, stale: false };
    const view = render(<AnnexPeerStatusSummary peerId="peer-a" observation={observation} debug />);
    expect(screen.queryByTestId('annex-status-endpoint')).not.toBeInTheDocument();
    expect(view.container).not.toHaveTextContent('192.0.2.15');
    view.rerender(<AnnexPeerStatusSummary peerId="peer-a" observation={{ ...observation, snapshot: presentAnnexStatus(statusFixture('Mini', true)) }} debug />);
    expect(screen.getByTestId('annex-status-endpoint')).toBeInTheDocument();
    view.rerender(<AnnexPeerStatusSummary peerId="peer-a" observation={observation} debug={false} />);
    expect(screen.queryByTestId('annex-peer-link-debug')).not.toBeInTheDocument();
  });

  it('leaves missing client, unloaded peers and malformed payloads honest', () => {
    const wire = { ...statusFixture(), machine: { name: null }, summary: { peerStoreLoaded: false }, peers: [], links: [], health: [] };
    const observation = { snapshot: presentAnnexStatus(wire), checkedAt: 1, stale: true };
    render(<><AnnexStatusSection observation={observation} debug={false} pending={false} error onDebug={vi.fn()} onRefresh={vi.fn()} />
      <AnnexPeerStatusSummary peerId="absent" observation={observation} debug={false} /></>);
    expect(screen.getAllByText(/App unknown · Version unknown/)).toHaveLength(2);
    expect(screen.getByText(/empty list does not mean no devices/)).toBeInTheDocument();
    expect(screen.getByText(/Current status is unconfirmed/)).toBeInTheDocument();
    expect(screen.getByText(/Last status read: Unknown/)).toBeInTheDocument();
    for (const bad of [null, [], 1, { pin: '123456', advertising: true }, { machine: {}, summary: {}, peers: [] }]) expect(() => presentAnnexStatus(bad)).toThrow('annex_status_invalid');
  });

  it('does not infer duplex from version, different links or the reported boolean', () => {
    const wire = statusFixture();
    wire.links[0].negotiatedFeatures = ['request'];
    wire.links.push({ ...wire.links[0], id: 'other', negotiatedFeatures: ['subscribe'] });
    const snapshot = presentAnnexStatus(wire);
    expect(duplexStatus(snapshot, 'peer-a')).toBe('Not negotiated on a single control link');
    snapshot.links = [];
    expect(duplexStatus(snapshot, 'peer-a')).toBe('Not negotiated — no control link observed');
  });

  it('never renders arbitrary remote fields, credentials, URLs or address-shaped labels', () => {
    const wire = statusFixture('https://private.example/path?token=secret', true);
    wire.peers[0].name = '192.0.2.99';
    wire.health[0].lastError.code = 'token=private';
    wire.machine.client.version = 'bearer private';
    Object.assign(wire, { secret: 'must-never-render', pin: '654321', pem: '-----BEGIN PRIVATE KEY-----' });
    const view = render(<AnnexStatusSection observation={{ snapshot: presentAnnexStatus(wire), checkedAt: 1, stale: false }} debug pending={false} error={false} onDebug={vi.fn()} onRefresh={vi.fn()} />);
    expect(view.container).not.toHaveTextContent(/private.example|must-never-render|654321|BEGIN PRIVATE|bearer private/);
  });

  it('keeps one concise summary line visible and collapses technical details by default (#4743)', () => {
    const observation = { snapshot: presentAnnexStatus(statusFixture()), checkedAt: 1, stale: false };
    render(<AnnexStatusSection observation={observation} debug={false} pending={false} error={false} onDebug={vi.fn()} onRefresh={vi.fn()} />);

    const summary = screen.getByTestId('annex-status-summary');
    expect(summary).toBeVisible();
    expect(summary).toHaveTextContent('Server Off · Advertising: unknown · 1 paired devices');
    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Observed by this computer.');

    const details = screen.getByTestId('annex-status-details') as HTMLDetailsElement;
    expect(details).not.toHaveAttribute('open');
    expect(details.open).toBe(false);
    expect(screen.getByTestId('annex-status-discovery')).not.toBeVisible();
    expect(screen.getByText(/permissions are not visible to Clubhouse/)).not.toBeVisible();

    fireEvent.click(screen.getByText('Status details'));
    expect(details).toHaveAttribute('open');
    expect(details.open).toBe(true);
    expect(screen.getByTestId('annex-status-discovery')).toBeVisible();
    expect(screen.getByText(/Server Off · Client On · Network Off/)).toBeVisible();
  });

  it('keeps observation status, peer-store warning and possibleOsBlock hint visible while collapsed (#4743)', () => {
    const wire = {
      ...statusFixture(),
      summary: { peerStoreLoaded: false },
      peers: [],
      discovery: {
        advertise: { state: 'error', errorCode: 'EHOSTUNREACH', errorAt: '2026-12-01T12:00:00Z' },
        discover: { state: 'confirmed' },
        possibleOsBlock: true,
      },
    };
    const observation = { snapshot: presentAnnexStatus(wire), checkedAt: 1, stale: true };
    render(<AnnexStatusSection observation={observation} debug={false} pending error={false} onDebug={vi.fn()} onRefresh={vi.fn()} />);

    const details = screen.getByTestId('annex-status-details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Reading status…');
    expect(screen.getByText(/Saved peer status has not been loaded/)).toBeVisible();
    expect(screen.getByTestId('annex-status-os-block')).toBeVisible();
    expect(screen.getByText(/permissions are not visible to Clubhouse/)).not.toBeVisible();
  });
});

describe('Annex discovery status (HOST-07)', () => {
  const observe = (discovery: unknown) => ({ snapshot: presentAnnexStatus({ ...statusFixture(), discovery }), checkedAt: 1, stale: false });
  const section = (observation: ReturnType<typeof observe>) => render(<AnnexStatusSection observation={observation} debug={false} pending={false} error={false} onDebug={vi.fn()} onRefresh={vi.fn()} />);

  it('shows unknown for a peer that sends nothing, and never says the OS allowed it', () => {
    section({ snapshot: presentAnnexStatus(statusFixture()), checkedAt: 1, stale: false });
    expect(screen.getByTestId('annex-status-discovery')).toHaveTextContent('Advertising: unknown · Browsing: unknown');
    expect(screen.getByText(/permissions are not visible to Clubhouse/)).toBeInTheDocument();
  });
  it('shows a socket error with its code and the OS hint', () => {
    section(observe({ advertise: { state: 'error', errorCode: 'EHOSTUNREACH', errorAt: '2026-12-01T12:00:00Z' }, discover: { state: 'confirmed' }, possibleOsBlock: true }));
    expect(screen.getByTestId('annex-status-discovery')).toHaveTextContent('Advertising: error (EHOSTUNREACH)');
    expect(screen.getByText(/System Settings/, { selector: 'p' })).toHaveTextContent(/Local Network/);
  });
  it('drops an error code that is not code-shaped and an unrecognised state', () => {
    section(observe({ advertise: { state: 'error', errorCode: 'connect to 10.0.0.1 failed' }, discover: { state: 'granted' } }));
    expect(screen.getByTestId('annex-status-discovery')).toHaveTextContent('Advertising: error · Browsing: unknown');
  });
});
