import { describe, expect, it } from 'vitest';
import {
  discoveryRoleText,
  duplexStatus,
  presentAnnexStatus,
  statusName,
  statusOnOff,
  statusYesNo,
  type StatusDiscoveryRole,
  type StatusSnapshot,
} from './annexStatusPresentation';
import { statusFixture } from './annexStatusFixtures.test-helper';

describe('statusName', () => {
  it.each([null, undefined, 42, {}, [], '', '   \t\n  '])('returns Unknown for blank or non-string input %j', (value) => {
    expect(statusName(value)).toBe('Unknown');
  });

  it('preserves ordinary machine names and truncates at 200 characters', () => {
    expect(statusName('Mac Studio')).toBe('Mac Studio');
    const longName = 'word '.repeat(50);
    expect(statusName(longName)).toBe(longName.slice(0, 200));
    expect(statusName(longName)).toHaveLength(200);
  });

  it.each([
    ['PEM header', '-----BEGIN PRIVATE KEY-----'],
    ['PEM footer', '-----END CERTIFICATE-----'],
    ['https URL', 'https://host.example/secret'],
    ['wss URL', 'wss://peer.local/ws'],
    ['bearer token', 'bearer abcdef'],
    ['token assignment', 'token=secret123'],
    ['secret assignment', 'secret: topsecret'],
    ['password assignment', 'password=hunter2'],
    ['pin assignment', 'pin: 123456'],
    ['key assignment', 'key=abcd'],
    ['IPv4 address', 'host 192.0.2.15'],
    ['IPv6 address', 'fe80::1'],
    ['host:port', 'mini.local:7443'],
    ['long base64-like secret', 'A'.repeat(32)],
    ['JWT-like dotted token', 'abcdefgh.ijk.lmn'],
  ])('redacts %s', (_label, input) => {
    expect(statusName(input)).toBe('[redacted]');
  });
});

describe('statusYesNo and statusOnOff', () => {
  it('formats booleans and unknown values honestly', () => {
    expect(statusYesNo(true)).toBe('Yes');
    expect(statusYesNo(false)).toBe('No');
    expect(statusYesNo(null)).toBe('Unknown');
    expect(statusYesNo(undefined)).toBe('Unknown');

    expect(statusOnOff(true)).toBe('On');
    expect(statusOnOff(false)).toBe('Off');
    expect(statusOnOff(null)).toBe('Unknown');
    expect(statusOnOff(undefined)).toBe('Unknown');
  });
});

describe('presentAnnexStatus', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['primitive', 'ok'],
    ['array', []],
    ['missing machine', { summary: {}, peers: [], links: [], health: [], discovered: [] }],
    ['missing summary', { machine: {}, peers: [], links: [], health: [], discovered: [] }],
    ['non-object machine', { machine: 'mini', summary: {}, peers: [], links: [], health: [], discovered: [] }],
    ['non-array peers', { machine: {}, summary: {}, peers: {}, links: [], health: [], discovered: [] }],
    ['non-array links', { machine: {}, summary: {}, peers: [], links: null, health: [], discovered: [] }],
    ['non-array health', { machine: {}, summary: {}, peers: [], links: [], health: 'bad', discovered: [] }],
    ['non-array discovered', { machine: {}, summary: {}, peers: [], links: [], health: [], discovered: 0 }],
    ['oversized list (> 4096)', { machine: {}, summary: {}, peers: Array.from({ length: 4097 }), links: [], health: [], discovered: [] }],
  ])('rejects malformed payload (%s)', (_label, raw) => {
    expect(() => presentAnnexStatus(raw)).toThrow('annex_status_invalid');
  });

  it('projects machine metadata, version fallbacks, fingerprint validation, and offered features', () => {
    const raw = statusFixture('Studio', false);
    const duplicateFeatures = Array.from({ length: 80 }, (_, i) => `feat-${i}`);
    raw.machine = {
      name: 'Studio',
      fingerprint: 'aa:bb:cc:dd:ee:ff:00:11',
      client: {
        app: 'clubhouse',
        version: '',
        build: '0123456789abcdef0123456789abcdef',
        platform: 'darwin',
        protocol: undefined as unknown as number,
      },
      appVersion: '2.4.0',
      controlProtocolVersion: 3,
      offeredFeatures: ['request', 'request', 'bad feature!', 'token=secret', ...duplicateFeatures],
    };

    const snapshot = presentAnnexStatus(raw);
    expect(snapshot.machine.name).toBe('Studio');
    expect(snapshot.machine.fingerprint).toBe('aa:bb:cc:dd:ee:ff:00:11');
    expect(snapshot.machine.version).toEqual({
      app: 'clubhouse',
      version: '2.4.0',
      build: '0123456789ab',
      platform: 'darwin',
      protocol: 3,
    });
    expect(snapshot.machine.offeredFeatures).toHaveLength(64);
    expect(snapshot.machine.offeredFeatures[0]).toBe('request');
    expect(snapshot.machine.offeredFeatures).not.toContain('bad feature!');
    expect(snapshot.machine.offeredFeatures).not.toContain('token=secret');
  });

  it('nulls invalid fingerprints, non-hex/invalid builds, and invalid protocol counts', () => {
    const raw = statusFixture();
    raw.machine = {
      name: 'Host',
      fingerprint: 'not-a-hex-fingerprint',
      client: {
        app: 'clubhouse',
        version: '1.0.0',
        build: 'dev-build.1',
        platform: 'linux',
        protocol: -1,
      },
      appVersion: '1.0.0',
      controlProtocolVersion: 1.5,
      offeredFeatures: 'not-an-array' as unknown as string[],
    };

    const snapshot = presentAnnexStatus(raw);
    expect(snapshot.machine.fingerprint).toBeNull();
    expect(snapshot.machine.version.build).toBe('dev-build.1');
    expect(snapshot.machine.version.protocol).toBeNull();
    expect(snapshot.machine.offeredFeatures).toEqual([]);

    raw.machine.fingerprint = 'a'.repeat(25);
    expect(presentAnnexStatus(raw).machine.fingerprint).toBeNull();
  });

  it('projects settings and discovery blocks, keeping error details only in the error state', () => {
    const raw = {
      ...statusFixture(),
      settings: {
        server_enabled: true,
        client_enabled: false,
        network_enabled: 'yes',
        discovery_enabled: null,
        process_restricted: false,
        effective_scope: 'selected_interface',
      },
      discovery: {
        advertise: { state: 'error', errorCode: 'EHOSTUNREACH', errorAt: '2026-12-01T12:00:00Z' },
        discover: { state: 'confirmed', errorCode: 'SHOULD_DROP', errorAt: '2026-12-01T12:00:00Z' },
        possibleOsBlock: true,
      },
    };

    const snapshot = presentAnnexStatus(raw);
    expect(snapshot.settings).toEqual({
      server: true,
      client: false,
      network: null,
      discovery: null,
      restricted: false,
      scope: 'selected_interface',
    });
    expect(snapshot.discovery).toEqual({
      advertise: { state: 'error', errorCode: 'EHOSTUNREACH', errorAt: '2026-12-01T12:00:00.000Z' },
      discover: { state: 'confirmed', errorCode: null, errorAt: null },
      possibleOsBlock: true,
    });

    const invalidDiscovery = presentAnnexStatus({
      ...statusFixture(),
      settings: null,
      discovery: {
        advertise: { state: 'error', errorCode: 'lowercase_invalid', errorAt: 'not-a-date' },
        discover: { state: 'bogus_state' },
        possibleOsBlock: 'yes',
      },
    });
    expect(invalidDiscovery.settings).toBeNull();
    expect(invalidDiscovery.discovery).toEqual({
      advertise: { state: 'error', errorCode: null, errorAt: null },
      discover: { state: 'unknown', errorCode: null, errorAt: null },
      possibleOsBlock: false,
    });

    const unknownScope = presentAnnexStatus({
      ...statusFixture(),
      settings: { effective_scope: 'wan' },
    });
    expect(unknownScope.settings?.scope).toBe('unknown');
  });

  it('filters invalid peers, links, health, and discovered entries while gating endpoints on debugAllowed', () => {
    const raw = {
      ...statusFixture('Mini', true),
      peers: [
        null,
        { id: 'bad id with spaces', name: 'Bad' },
        {
          id: 'peer-phone',
          name: 'Phone',
          kind: 'phone',
          online: false,
          lastSeen: '2026-12-05T08:30:00Z',
          version: { app: 'clubhouse-ios', version: '1.0', protocolVersion: 2 },
          mismatch: null,
        },
        {
          id: 'peer-other',
          name: 'Other',
          kind: 'tablet',
          online: 'maybe',
          lastSeen: 'invalid',
          version: null,
          mismatch: { protocol: 'yes', version: true, missingFeatures: ['request', 'request', 'bad token'] },
        },
      ],
      links: [
        { id: 'missing-health', peerId: 'peer-phone', channel: 'control', direction: 'in' },
        { id: 'bad-chan', healthId: 'h1', peerId: 'peer-phone', channel: 'other', direction: 'in' },
        { id: 'bad-dir', healthId: 'h1', peerId: 'peer-phone', channel: 'control', direction: 'sideways' },
        {
          id: 'l-lan',
          healthId: 'h-lan',
          peerId: 'peer-phone',
          channel: 'control',
          direction: 'in',
          transport: 'lan',
          connectedAt: '2026-12-05T09:00:00Z',
          controlReady: true,
          negotiatedFeatures: ['request', 'subscribe'],
          reverseSubscriptionActive: false,
          endpoint: { host: '192.0.2.10', port: 7443 },
        },
        {
          id: 'l-tunnel-blocked',
          healthId: 'h-tun',
          peerId: 'peer-phone',
          channel: 'events',
          direction: 'out',
          transport: 'quantum',
          controlReady: null,
          negotiatedFeatures: ['request', 'subscribe'],
          duplex: true,
          endpoint: { host: 'abc.devtunnels.ms.', port: 443 },
        },
        {
          id: 'l-port-out-of-range',
          healthId: 'h-port',
          peerId: 'peer-phone',
          channel: 'control',
          direction: 'out',
          transport: 'tunnel',
          controlReady: true,
          negotiatedFeatures: ['request'],
          endpoint: { host: 'relay.example', port: 70000 },
        },
        {
          id: 'l-secret-host',
          healthId: 'h-sec',
          peerId: 'peer-phone',
          channel: 'control',
          direction: 'out',
          transport: 'tailscale',
          controlReady: false,
          negotiatedFeatures: [],
          endpoint: { host: 'A'.repeat(32), port: 443 },
        },
      ],
      health: [
        { peerId: 'bad id' },
        {
          peerId: 'peer-phone',
          channel: 'invalid channel',
          direction: 'in',
          windowMs: -5,
          reconnectCount: 2,
          handshakeTimeouts: 0,
          sampleLimited: false,
          lastError: { code: 'ECONNRESET', at: '2026-12-05T09:01:00Z' },
        },
        {
          peerId: 'peer-other',
          channel: 'control',
          direction: 'out',
          windowMs: 60000,
          reconnectCount: 1.5,
          handshakeTimeouts: null,
          sampleLimited: true,
          lastError: { code: 'token=secret', at: '2026-12-05T09:01:00Z' },
        },
      ],
      discovered: [
        { id: 'bad id', name: 'Ignored' },
        { id: 'disc-1', name: 'Workstation' },
        { id: 'disc-2', name: 'https://leaky.example/path' },
      ],
      extraUnknownRootField: 'never-copied',
    };

    const snapshot = presentAnnexStatus(raw);
    expect(snapshot.debugAllowed).toBe(true);
    expect('extraUnknownRootField' in snapshot).toBe(false);

    expect(snapshot.peers).toEqual([
      {
        id: 'peer-phone',
        name: 'Phone',
        kind: 'phone',
        online: false,
        lastSeen: '2026-12-05T08:30:00.000Z',
        version: { app: 'clubhouse-ios', version: '1.0', build: null, platform: null, protocol: 2 },
        mismatch: null,
      },
      {
        id: 'peer-other',
        name: 'Other',
        kind: 'unknown',
        online: null,
        lastSeen: null,
        version: { app: null, version: null, build: null, platform: null, protocol: null },
        mismatch: { protocol: false, version: true, missingFeatures: ['request'] },
      },
    ]);

    expect(snapshot.links).toEqual([
      {
        id: 'l-lan',
        healthId: 'h-lan',
        peerId: 'peer-phone',
        channel: 'control',
        direction: 'in',
        transport: 'lan',
        connectedAt: '2026-12-05T09:00:00.000Z',
        controlReady: true,
        negotiatedFeatures: ['request', 'subscribe'],
        reverseSubscriptionActive: false,
        duplex: true,
        endpoint: { host: '192.0.2.10', port: 7443 },
      },
      {
        id: 'l-tunnel-blocked',
        healthId: 'h-tun',
        peerId: 'peer-phone',
        channel: 'events',
        direction: 'out',
        transport: 'unknown',
        connectedAt: null,
        controlReady: null,
        negotiatedFeatures: ['request', 'subscribe'],
        reverseSubscriptionActive: null,
        duplex: null,
      },
      {
        id: 'l-port-out-of-range',
        healthId: 'h-port',
        peerId: 'peer-phone',
        channel: 'control',
        direction: 'out',
        transport: 'tunnel',
        connectedAt: null,
        controlReady: true,
        negotiatedFeatures: ['request'],
        reverseSubscriptionActive: null,
        duplex: false,
        endpoint: { host: 'relay.example', port: null },
      },
      {
        id: 'l-secret-host',
        healthId: 'h-sec',
        peerId: 'peer-phone',
        channel: 'control',
        direction: 'out',
        transport: 'tailscale',
        connectedAt: null,
        controlReady: false,
        negotiatedFeatures: [],
        reverseSubscriptionActive: null,
        duplex: false,
      },
    ]);

    expect(snapshot.health).toEqual([
      {
        peerId: 'peer-phone',
        channel: 'unknown',
        direction: 'in',
        windowMs: null,
        reconnectCount: 2,
        handshakeTimeouts: 0,
        sampleLimited: false,
        lastError: { code: 'ECONNRESET', at: '2026-12-05T09:01:00.000Z' },
      },
      {
        peerId: 'peer-other',
        channel: 'control',
        direction: 'out',
        windowMs: 60000,
        reconnectCount: null,
        handshakeTimeouts: null,
        sampleLimited: true,
        lastError: null,
      },
    ]);

    expect(snapshot.discovered).toEqual([
      { id: 'disc-1', name: 'Workstation' },
      { id: 'disc-2', name: '[redacted]' },
    ]);

    // When debug is requested but not allowed (or vice versa), endpoints are stripped.
    const noDebug = presentAnnexStatus({ ...raw, debug: { requested: true, allowed: false } });
    expect(noDebug.debugAllowed).toBe(false);
    expect(noDebug.links.every((l) => l.endpoint === undefined)).toBe(true);
  });
});

describe('duplexStatus', () => {
  function baseSnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
    return {
      ...presentAnnexStatus(statusFixture()),
      ...overrides,
    };
  }

  it('returns unknown when the peer is absent from the snapshot', () => {
    expect(duplexStatus(baseSnapshot(), 'missing-peer')).toBe('Unknown — no current status observation');
  });

  it('returns Negotiated when any control link has duplex true', () => {
    expect(duplexStatus(baseSnapshot(), 'peer-a')).toBe('Negotiated');
  });

  it('reports offline and unknown online states when no duplex control link exists', () => {
    const snap = baseSnapshot({ links: [] });
    snap.peers[0].online = false;
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated — no live link observed');

    snap.peers[0].online = null;
    expect(duplexStatus(snap, 'peer-a')).toBe('Unknown — online state unavailable');
  });

  it('ignores non-control links when checking for a control link', () => {
    const snap = baseSnapshot();
    snap.links = [{ ...snap.links[0], channel: 'events', duplex: true }];
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated — no control link observed');
  });

  it('distinguishes unknown control readiness from not-ready control links', () => {
    const snap = baseSnapshot();
    snap.links = [{ ...snap.links[0], controlReady: null, duplex: null }];
    expect(duplexStatus(snap, 'peer-a')).toBe('Unknown — control readiness unavailable');

    snap.links = [{ ...snap.links[0], controlReady: false, duplex: false }];
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated — control not ready');
  });

  it('reports missing features and split features across control links', () => {
    const snap = baseSnapshot();
    snap.links = [{ ...snap.links[0], controlReady: true, negotiatedFeatures: [], duplex: false }];
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated — missing request, subscribe');

    snap.links = [{ ...snap.links[0], controlReady: true, negotiatedFeatures: ['request'], duplex: false }];
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated — missing subscribe');

    snap.links = [{ ...snap.links[0], controlReady: true, negotiatedFeatures: ['subscribe'], duplex: false }];
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated — missing request');

    snap.links = [
      { ...snap.links[0], id: 'c1', controlReady: true, negotiatedFeatures: ['request'], duplex: false },
      { ...snap.links[0], id: 'c2', controlReady: true, negotiatedFeatures: ['subscribe'], duplex: false },
    ];
    expect(duplexStatus(snap, 'peer-a')).toBe('Not negotiated on a single control link');
  });
});

describe('discoveryRoleText', () => {
  it.each<[StatusDiscoveryRole | undefined, 'Advertising' | 'Browsing', string]>([
    [{ state: 'off', errorCode: null, errorAt: null }, 'Advertising', 'Advertising: off'],
    [{ state: 'stopped', errorCode: null, errorAt: null }, 'Browsing', 'Browsing: stopped'],
    [{ state: 'error', errorCode: 'EPERM', errorAt: null }, 'Advertising', 'Advertising: error (EPERM)'],
    [{ state: 'error', errorCode: null, errorAt: null }, 'Browsing', 'Browsing: error'],
    [
      { state: 'confirmed', errorCode: null, errorAt: null },
      'Advertising',
      'Advertising: reported up by the network stack (not verified from other computers)',
    ],
    [
      { state: 'unconfirmed', errorCode: null, errorAt: null },
      'Browsing',
      'Browsing: started, no confirmation or errors yet',
    ],
    [{ state: 'unknown', errorCode: null, errorAt: null }, 'Advertising', 'Advertising: unknown'],
    [undefined, 'Browsing', 'Browsing: unknown'],
  ])('formats %j for %s honestly without claiming OS permission is granted', (role, noun, expected) => {
    const text = discoveryRoleText(role, noun);
    expect(text).toBe(expected);
    expect(text).not.toMatch(/permission.*granted/i);
  });
});
