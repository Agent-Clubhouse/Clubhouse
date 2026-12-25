import { describe, it, expect } from 'vitest';
import type { NetworkInterfaceInfo } from 'os';
import { buildPairingUrl, normalizeCertFingerprint, pairingHosts, parsePairingUrl } from './annex-pairing-url';

const CERT_HEX = 'ab'.repeat(32);
const CERT_COLONS = Array(32).fill('AB').join(':');
const ID = Array(16).fill('0F').join(':');

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, family: 'IPv4', internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null };
}

describe('normalizeCertFingerprint', () => {
  it('turns the colon-separated uppercase X509 form into 64 lowercase hex chars', () => {
    expect(normalizeCertFingerprint(CERT_COLONS)).toBe(CERT_HEX);
  });
  it('keeps an already normalized fingerprint', () => {
    expect(normalizeCertFingerprint(CERT_HEX)).toBe(CERT_HEX);
  });
  it.each(['', 'ab:cd', 'zz'.repeat(32), 'ab'.repeat(33)])('rejects %s', (value) => {
    expect(normalizeCertFingerprint(value)).toBeNull();
  });
});

describe('pairingHosts', () => {
  it('orders 192.168, 10, 172.16/12, then Tailscale, then other addresses even when discovered in reverse priority order', () => {
    const interfaces = {
      en9: [v4('203.0.113.7')],
      utun3: [v4('100.101.102.103')],
      en5: [v4('172.20.1.4')],
      en1: [v4('10.0.0.5')],
      en0: [v4('192.168.1.20')],
    };
    expect(pairingHosts(interfaces, '0.0.0.0')).toEqual([
      '192.168.1.20', '10.0.0.5', '172.20.1.4', '100.101.102.103', '203.0.113.7',
    ]);
  });

  it('enforces exact subnet boundaries for private, CGNAT, and non-routable IPv4 ranges', () => {
    const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      empty: undefined,
      // Non-routable addresses (even with internal: false) must be dropped.
      blocked: [
        v4('0.0.0.1'),
        v4('127.0.0.1'),
        v4('169.254.10.2'),
        v4('224.0.0.1'),
        v4('255.255.255.255'),
        // Malformed IPv4 literals must also be dropped.
        v4('192.168.1'),
        v4('192.168.1.1.1'),
        v4('192.168.1.256'),
        v4('192.168.1.-1'),
        v4('x1.2.3.4'),
        v4('192.168.1.1a'),
        v4('192.168.1. 1'),
        v4('192.168.1.0001'),
        v4('192.168.1.1e2'),
        v4('192.168.1.1 '),
      ],
      // Put lower-priority and just-outside-edge addresses first so stable sort never hides misranking.
      other: [
        v4('1.1.1.1'),
        v4('126.0.0.1'),
        v4('128.0.0.1'),
        v4('223.255.255.1'),
        v4('169.253.0.1'),
        v4('168.254.0.1'),
        v4('192.167.0.1'),
        v4('193.168.0.1'),
        v4('172.15.0.1'),
        v4('172.32.0.1'),
        v4('99.64.0.1'),
        v4('101.64.0.1'),
        v4('100.63.0.1'),
        v4('100.128.0.1'),
      ],
      cgnat: [v4('100.64.0.1'), v4('100.127.0.1')],
      rfc1918_172: [v4('172.16.0.1'), v4('172.31.0.1')],
      rfc1918_192: [v4('192.168.1.255')],
    };
    expect(pairingHosts(interfaces, '0.0.0.0')).toEqual([
      '192.168.1.255',
      '172.16.0.1',
      '172.31.0.1',
      '100.64.0.1',
      '100.127.0.1',
      '1.1.1.1',
      '126.0.0.1',
      '128.0.0.1',
      '223.255.255.1',
      '169.253.0.1',
      '168.254.0.1',
      '192.167.0.1',
      '193.168.0.1',
      '172.15.0.1',
      '172.32.0.1',
      '99.64.0.1',
      '101.64.0.1',
      '100.63.0.1',
      '100.128.0.1',
    ]);
  });

  it('skips loopback, internal, link-local, IPv6 and addresses outside the ranges edges', () => {
    const interfaces = {
      lo0: [v4('127.0.0.1', true), { ...v4('::1', true), family: 'IPv6' as const }],
      en0: [v4('169.254.10.2'), { ...v4('fe80::1'), family: 'IPv6' as const }, v4('192.168.1.20')],
      bridge: [v4('10.1.1.1', true)],
      odd: [v4('100.63.0.1'), v4('172.32.0.1')],
    };
    // 100.63/172.32 are outside CGNAT and 172.16/12, so they rank last, not with them.
    expect(pairingHosts(interfaces, '0.0.0.0')).toEqual(['192.168.1.20', '100.63.0.1', '172.32.0.1']);
  });

  it('keeps interface order within a range and drops duplicates', () => {
    const interfaces = { en0: [v4('192.168.1.20')], en1: [v4('192.168.50.3'), v4('192.168.1.20')] };
    expect(pairingHosts(interfaces, '0.0.0.0')).toEqual(['192.168.1.20', '192.168.50.3']);
  });

  it('accepts the numeric family older Node versions report', () => {
    const info = { ...v4('10.0.0.5'), family: 4 } as unknown as NetworkInterfaceInfo;
    expect(pairingHosts({ en0: [info] }, '0.0.0.0')).toEqual(['10.0.0.5']);
  });

  it('returns only the bound address when the server is bound to one', () => {
    expect(pairingHosts({ en0: [v4('192.168.1.20'), v4('10.0.0.5')] }, '10.0.0.5')).toEqual(['10.0.0.5']);
  });
});

describe('buildPairingUrl', () => {
  const parts = {
    hosts: ['192.168.1.20', '100.101.102.103'],
    port: 53123,
    fingerprint: ID,
    certFingerprint: CERT_COLONS,
    pin: '042917',
    name: "Mason's Mac Studio+Pro",
  };

  it('encodes the v1 contract with repeated hosts and percent-encoded values', () => {
    const url = buildPairingUrl(parts)!;
    expect(url).toBe(
      'clubhousego://pair?v=1&host=192.168.1.20&host=100.101.102.103&port=53123'
      + `&id=${ID.replace(/:/g, '%3A')}&cert=${CERT_HEX}&pin=042917&name=Mason%27s%20Mac%20Studio%2BPro`,
    );
  });

  it('accepts port 1 as the lowest valid port', () => {
    expect(buildPairingUrl({ ...parts, port: 1 })).toContain('&port=1&');
  });

  it.each([
    ['no hosts', { hosts: [] }],
    ['no port', { port: 0 }],
    ['negative port', { port: -1 }],
    ['no identity', { fingerprint: '' }],
    ['a bad certificate fingerprint', { certFingerprint: 'nope' }],
    ['no PIN', { pin: '' }],
  ])('is null with %s', (_label, override) => {
    expect(buildPairingUrl({ ...parts, ...override })).toBeNull();
  });
});

describe('parsePairingUrl', () => {
  const parts = { hosts: ['192.168.1.20', '100.64.0.5'], port: 7432, fingerprint: 'ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89', certFingerprint: 'AB:'.repeat(31) + 'AB', pin: '012345', name: 'Mason’s Mac mini' };

  it('reads back every part of a link the settings page shows', () => {
    expect(parsePairingUrl(buildPairingUrl(parts)!)).toEqual({ ...parts, certFingerprint: 'ab'.repeat(32) });
  });

  it('tolerates surrounding ASCII and Unicode whitespace from a paste', () => {
    expect(parsePairingUrl(`  ${buildPairingUrl(parts)!}\n`)?.pin).toBe('012345');
    expect(parsePairingUrl(`\uFEFF\u00A0${buildPairingUrl(parts)!}\u00A0`)?.pin).toBe('012345');
  });

  it('normalizes uppercase identity, trims host values, accepts opaque path and boundary ports, and defaults missing name', () => {
    const upper = buildPairingUrl({ ...parts, fingerprint: parts.fingerprint.toUpperCase(), port: 1 })!;
    expect(parsePairingUrl(upper)).toMatchObject({
      fingerprint: parts.fingerprint,
      port: 1,
    });

    const maxPort = buildPairingUrl({ ...parts, port: 65535 })!
      .replace('clubhousego://pair?', 'clubhousego:///pair?')
      .replace('host=192.168.1.20', 'host=%20192.168.1.20%20&host=%20%20')
      .replace(/&name=[^&]+/, '');
    expect(parsePairingUrl(maxPort)).toEqual({
      hosts: ['192.168.1.20', '100.64.0.5'],
      port: 65535,
      fingerprint: parts.fingerprint,
      certFingerprint: 'ab'.repeat(32),
      pin: '012345',
      name: '',
    });
  });

  it.each([
    ['another scheme', (u: string) => u.replace('clubhousego://', 'https://')],
    ['a trailing slash on an opaque pair path', (u: string) => u.replace('clubhousego://pair?', 'clubhousego:pair/?')],
    ['another version', (u: string) => u.replace('v=1', 'v=2')],
    ['no host', (u: string) => u.replace(/host=[^&]+&/g, '')],
    ['a zero port', (u: string) => u.replace('port=7432', 'port=0')],
    ['a port above 65535', (u: string) => u.replace('port=7432', 'port=65536')],
    ['a non-integer port', (u: string) => u.replace('port=7432', 'port=7432.5')],
    ['a missing certificate hash', (u: string) => u.replace(/&cert=[0-9a-f]+/, '')],
    ['a short certificate hash', (u: string) => u.replace(/cert=[0-9a-f]+/, 'cert=abcd')],
    ['a malformed identity', (u: string) => u.replace(/id=[^&]+/, 'id=not-an-id')],
    ['a prefix-injected identity', (u: string) => u.replace('id=', 'id=xx')],
    ['a suffix-injected identity', (u: string) => u.replace(/(&cert=)/, 'xx$1')],
    ['a PIN that is not six digits', (u: string) => u.replace('pin=012345', 'pin=12ab')],
    ['a prefix-injected PIN', (u: string) => u.replace('pin=012345', 'pin=x012345')],
    ['a suffix-injected PIN', (u: string) => u.replace('pin=012345', 'pin=012345x')],
    ['a seven-digit PIN', (u: string) => u.replace('pin=012345', 'pin=0123456')],
  ])('refuses a link with %s', (_label, change) => {
    expect(parsePairingUrl(change(buildPairingUrl(parts)!))).toBeNull();
  });

  it('refuses text that is not a URL', () => {
    expect(parsePairingUrl('012345')).toBeNull();
  });
});
