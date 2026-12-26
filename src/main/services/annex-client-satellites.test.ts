import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  confirmConnectivity, isMachineConnected, lastConfirmed, lastConfirmedConnectivity, machineAlias,
  newSatellite, satelliteAddress, satelliteFor, satelliteKeyFor, satellites, satelliteUrl,
} from './annex-client-satellites';
import { SatelliteLink } from './annex-satellite-link';

const peer = { fingerprint: 'Aa:Bb', alias: 'Studio', icon: 'computer', color: 'blue' };

afterEach(() => {
  satellites.clear();
  lastConfirmed.clear();
  vi.restoreAllMocks();
});

describe('paired satellites', () => {
  it('starts with display fields and a fresh link, excluding saved routes and trust material', () => {
    const saved = { ...peer, tlsCertificatePem: 'private', knownHosts: ['old.local'], mainPort: 7000, snapshotReceipt: 'old' };
    const sat = newSatellite(saved, 'discovering');
    expect(sat).toStrictEqual({
      ...peer, id: 'Aa:Bb', state: 'discovering', host: '', mainPort: 0, pairingPort: 0,
      snapshot: null, lastError: null, link: expect.any(SatelliteLink),
      reconnectAttempt: 0, discovered: null, candidateIndex: 0,
    });
    sat.link.haltFor('pairing');
    expect(newSatellite(saved, 'disconnected').link.halt).toBeNull();
    expect(satellites.size).toBe(0);
  });

  it('matches the fingerprint case-insensitively but returns the pinned spelling', () => {
    const other = newSatellite({ ...peer, fingerprint: 'cc' }, 'connected');
    const sat = newSatellite(peer, 'connecting');
    satellites.set(other.id, other);
    satellites.set(sat.id, sat);
    expect(satelliteFor('AA:bb')).toBe(sat);
    expect(satelliteKeyFor('aa:bb')).toBe('Aa:Bb');
    expect(machineAlias('AA:BB')).toBe('Studio');
    sat.alias = '';
    expect(machineAlias('aa:bb')).toBeUndefined();
    expect(isMachineConnected('aa:bb')).toBe(false);
    sat.state = 'connected';
    expect(isMachineConnected('aa:bb')).toBe(true);
    expect(satelliteFor('missing')).toBeUndefined();
    expect(isMachineConnected('missing')).toBe(false);
  });

  it('reports the most recent heartbeat in ISO time independently of the connection record', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const sat = newSatellite(peer, 'connected');
    expect(lastConfirmedConnectivity('aa:bb')).toBeUndefined();
    confirmConnectivity(sat);
    expect(lastConfirmedConnectivity('AA:BB')).toBe('1970-01-01T00:00:00.000Z');
    now.mockReturnValue(3_456);
    confirmConnectivity(sat);
    expect(lastConfirmedConnectivity('aa:bb')).toBe('1970-01-01T00:00:03.456Z');
    expect(lastConfirmedConnectivity('cc')).toBeUndefined();
  });

  it('formats a complete endpoint with the main port and preserves the URL path and scheme', () => {
    const sat = newSatellite(peer, 'disconnected');
    satellites.set(sat.id, sat);
    sat.mainPort = 7443;
    expect(satelliteAddress(sat.id)).toBeUndefined();
    sat.mainPort = 0;
    sat.host = '2001:db8::1';
    sat.pairingPort = 9000;
    expect(satelliteAddress(sat.id)).toBeUndefined();
    sat.mainPort = 7443;
    expect(satelliteAddress(sat.id)).toBe('[2001:db8::1]:7443');
    expect(satelliteUrl(sat, '/chat?before=4')).toBe('https://[2001:db8::1]:7443/chat?before=4');
    sat.host = 'studio.local';
    expect(satelliteUrl(sat, '/ws', 'wss')).toBe('wss://studio.local:7443/ws');
  });
});
