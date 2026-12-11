import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncBuiltinESMExports } from 'module';
import type { AnnexPeer } from '../../shared/types';
import { AnnexPeerStore, OBSERVATION_FIELDS, PEER_FIELD_CLASS, PEER_OBSERVATION_FLUSH_MS, resetPeerPersistenceForTests } from './annex-peer-store';
import { copySavedPairing, freshSavedPairing } from './annex-pairing-incarnation';

vi.mock('electron', () => ({ app: { getPath: vi.fn(() => ''), on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const INVALID_BACKUP = JSON.stringify({ invalid: true, reason: 'trust-change' });
const base: AnnexPeer = {
  fingerprint: 'fixture-peer', publicKey: 'public-1', alias: 'Fixture', icon: 'computer', color: 'indigo',
  pairedAt: '2026-11-30T00:00:00.000Z', lastSeen: '2026-11-30T00:00:00.000Z', role: 'satellite', kind: 'desktop',
  tlsCertificateFingerprint: 'pin-1', tlsCertificatePem: 'pem-1', pairingId: 'pairing-1', networkPending: false,
  knownHosts: ['a.local'], hostPorts: { 'a.local': 7432 }, mainPort: 7432, sharedEndpoints: { 'a.local': 7432 },
  typedHost: 'a.local:7432', typedHostCert: 'cert-1', privateHosts: ['a.local'], announcedReach: { hosts: ['a.local'], port: 7432 },
  heldRoutes: { heldAt: '2026-11-29T00:00:00.000Z', knownHosts: ['old.local'] }, addedBy: 'adder-1', client: { app: 'clubhouse', version: '1.0.0' },
};
// One valid changed value per known field. Typed as a full Record so a new field fails to compile here too.
const changed: Record<keyof AnnexPeer, unknown> = {
  fingerprint: 'fixture-peer-2', publicKey: 'public-2', role: 'controller', kind: 'phone',
  tlsCertificateFingerprint: 'pin-2', tlsCertificatePem: 'pem-2', pairingId: 'pairing-2', pairedAt: '2026-12-01T00:00:00.000Z', networkPending: true,
  lastSeen: '2026-12-01T00:00:00.000Z', knownHosts: ['b.local'], hostPorts: { 'b.local': 7433 }, mainPort: 7433, sharedEndpoints: { 'b.local': 7433 },
  alias: 'Renamed', icon: 'phone', color: 'red', typedHost: 'b.local:7433', typedHostCert: 'cert-2', privateHosts: ['b.local'],
  announcedReach: { hosts: ['b.local'], port: 7433 }, heldRoutes: { heldAt: '2026-11-30T00:00:00.000Z', knownHosts: ['older.local'] },
  addedBy: 'adder-2', client: { app: 'clubhouse', version: '1.0.1' },
};
const fieldsOf = (kind: 'trust' | 'observation' | 'retained') =>
  (Object.keys(PEER_FIELD_CLASS) as (keyof AnnexPeer)[]).filter((key) => PEER_FIELD_CLASS[key] === kind);

let directory: string;
let file: string;
let store: AnnexPeerStore;
let saved: AnnexPeer;
let renames: string[];

beforeEach(() => {
  vi.useFakeTimers();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-field-class-'));
  file = path.join(directory, 'annex-peers.json');
  resetPeerPersistenceForTests();
  store = new AnnexPeerStore(file);
  store.load();
  saved = freshSavedPairing({ ...base, legacyExtra: { value: 'kept' } } as AnnexPeer);
  store.save([saved]);
  renames = [];
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    const marker = fs.readFileSync(from, 'utf8') === INVALID_BACKUP;
    renames.push(`${to === file ? 'main' : to === `${file}.bak` ? 'backup' : String(to)}${marker ? ':invalid' : ''}`);
    rename(from, to);
  });
  syncBuiltinESMExports();
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers();
  store.dispose(); resetPeerPersistenceForTests();
  fs.rmSync(directory, { recursive: true, force: true });
});
const withField = (key: string, value: unknown) => copySavedPairing(saved, { ...saved, [key]: value } as AnnexPeer);
const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'))[0];

describe('PEER_FIELD_CLASS', () => {
  it('classifies every AnnexPeer field, and its observation fields are exactly OBSERVATION_FIELDS', () => {
    expectTypeOf(PEER_FIELD_CLASS).toEqualTypeOf<Record<keyof AnnexPeer, 'trust' | 'observation' | 'retained'>>();
    type Unclassified = Exclude<keyof AnnexPeer, keyof typeof PEER_FIELD_CLASS>;
    expectTypeOf<Unclassified>().toEqualTypeOf<never>();
    expect(Object.keys(PEER_FIELD_CLASS).sort()).toEqual(Object.keys(changed).sort());
    expect(new Set(fieldsOf('observation'))).toEqual(new Set(OBSERVATION_FIELDS));
    expect(fieldsOf('trust').sort()).toEqual(['fingerprint', 'kind', 'networkPending', 'pairedAt', 'pairingId', 'publicKey', 'role',
      'tlsCertificateFingerprint', 'tlsCertificatePem']);
  });
});

describe('commit class per field', () => {
  it.each([...fieldsOf('trust').map((key) => [key, changed[key]] as const), ['futureField', { from: 'newer build' }] as const])(
    'a %s change commits immediately and invalidates the backup before main', (key, value) => {
      store.observe([withField(key, value)]);
      expect(renames).toEqual(['backup:invalid', 'main', 'backup']);
      expect(onDisk()[key]).toEqual(value);
      expect(onDisk().legacyExtra).toEqual({ value: 'kept' });
      expect(store.problem).toBeUndefined();
    });

  it.each([...fieldsOf('trust').map((key) => [key, changed[key]] as const), ['futureField', 'value'] as const])(
    'save() of a %s change writes the invalid backup marker before main', (key, value) => {
      store.save([withField(key, value)]);
      expect(renames).toEqual(['backup:invalid', 'main', 'backup']);
    });

  it('a changed unknown key value is a trust change too, and it is kept, not dropped', () => {
    store.save([withField('legacyExtra', { value: 'changed' })]);
    expect(renames).toEqual(['backup:invalid', 'main', 'backup']);
    expect(onDisk().legacyExtra).toEqual({ value: 'changed' });
  });

  it.each(fieldsOf('observation').map((key) => [key, changed[key]] as const))('a %s change is coalesced without a marker', (key, value) => {
    store.observe([withField(key, value)]);
    expect(renames).toEqual([]);
    vi.advanceTimersByTime(PEER_OBSERVATION_FLUSH_MS);
    expect(renames).toEqual(['main', 'backup']);
    expect(onDisk()[key]).toEqual(value);
  });

  it.each(fieldsOf('retained').map((key) => [key, changed[key]] as const))('a %s change keeps its existing cadence without a marker', (key, value) => {
    store.observe([withField(key, value)]);
    expect(renames).toEqual([]);
    store.save([withField(key, value)]);
    expect(renames).toEqual(['main', 'backup']);
    expect(onDisk()[key]).toEqual(value);
  });
});
