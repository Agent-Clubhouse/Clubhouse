/** Inert M1/M2 wire-shaped fixture: no sockets, settings or device actions. */
export function statusFixture(name = 'Mini', debug = false) {
  return {
    machine: { name, fingerprint: 'aa:bb:cc:dd', client: { app: 'clubhouse', version: '1.2.3', build: 'abc123', platform: 'darwin', protocol: 1 },
      appVersion: '1.2.3', controlProtocolVersion: 1, offeredFeatures: ['request', 'subscribe'] },
    settings: { server_enabled: false, client_enabled: true, network_enabled: false, effective_scope: 'loopback', discovery_enabled: false, process_restricted: true },
    debug: { requested: debug, allowed: debug }, summary: { peerStoreLoaded: true, pairedPeers: 1, onlinePeers: 1, liveLinks: 1, duplexLinks: 1 },
    peers: [{ id: 'peer-a', name: 'Laptop', kind: 'desktop', online: true, lastSeen: '2026-12-01T12:00:00Z',
      version: { app: 'clubhouse', version: '1.2.2', build: 'def123', protocolVersion: 2, platform: 'win32' },
      mismatch: { protocol: true, version: true, missingFeatures: ['subscribe'] } }],
    links: [{ id: 'link-1', healthId: 'health-1', peerId: 'peer-a', channel: 'control', direction: 'out', endpoint: { host: '192.0.2.15', port: 7443 },
      transport: 'tailscale', connectedAt: '2026-12-01T12:00:00Z', controlReady: true, negotiatedFeatures: ['request', 'subscribe'], reverseSubscriptionActive: true, duplex: true }],
    health: [{ peerId: 'peer-a', channel: 'control', direction: 'out', windowMs: 900000, reconnectCount: 3, handshakeTimeouts: 1,
      sampleLimited: true, lastError: { code: 'timeout', at: '2026-12-01T12:01:00Z' } }],
    discovered: [{ id: 'unpaired', name: 'Discovered studio' }],
  };
}
export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Answers the app's two status channels with these. */
export function serveStatus<P extends { local: unknown; peer: unknown }>(port: P): P {
  Object.assign(window.clubhouse.annex, { readDiagnosticStatus: port.local, readPeerDiagnosticStatus: port.peer });
  return port;
}
