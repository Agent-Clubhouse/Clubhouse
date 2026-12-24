/**
 * Desktops gossiping membership (#3107, #3061): each machine runs its own
 * copy of the membership module with its own peers and stored state, and
 * messages go through an outbox that a test can cut between any two machines.
 * Kept from the review that found join times moving between members.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fp = (n: string) => Array.from({ length: 16 }, () => n).join(':');
const cert = (n: string) => Array.from({ length: 32 }, () => n).join(':');
type Name = 'P' | 'A' | 'C' | 'X' | 'Q';
const NAMES: Name[] = ['P', 'A', 'C', 'X', 'Q'];
const CODE: Record<Name, string> = { P: '0a', A: '0b', C: '0c', X: '0d', Q: '0e' };
const FPS = Object.fromEntries(NAMES.map((n) => [n, fp(CODE[n])])) as Record<Name, string>;
const nameOf = (f: string) => NAMES.find((n) => FPS[n] === f.toLowerCase())!;

interface World {
  peers: Map<string, Record<string, unknown>>;
  stored: Record<string, unknown>;
  listener: ((from: string, message: unknown) => void) | null;
  provider: ((to?: string) => { members: unknown[]; removals: unknown[] }) | null;
  selfPairing: (() => { id: string; joinedAt: string } | undefined) | null;
  mod?: typeof import('./annex-network-membership');
  ended: Name[];
}
const worlds = Object.fromEntries(NAMES.map((n) => [n, { peers: new Map(), stored: {}, listener: null, provider: null, selfPairing: null, ended: [] }])) as unknown as Record<Name, World>;
let current: Name = 'P';
const down = new Set<string>();
const linkKey = (a: Name, b: Name) => [a, b].sort().join('-');
const outbox: Array<{ to: Name; from: Name; message: unknown }> = [];
function as<T>(who: Name, fn: () => T): T { const was = current; current = who; try { return fn(); } finally { current = was; } }

vi.mock('./settings-store', () => ({
  createSettingsStore: (_f: string, d: unknown) => ({
    get: () => (Object.keys(worlds[current].stored).length ? worlds[current].stored : d),
    save: (v: unknown) => { worlds[current].stored = JSON.parse(JSON.stringify(v)); },
  }),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ enableClient: true }), networkEnabled: () => true }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: FPS[current] }), computeFingerprint: (k: string) => (k.startsWith('key-') ? k.slice(4) : 'nope') }));
vi.mock('./annex-tls', () => ({
  certificateNamesIdentity: () => true,
  certificateFingerprint: (pem: string) => pem.replace('PEM-', ''),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase(),
}));
vi.mock('./annex-peers', () => ({
  listPeers: () => [...worlds[current].peers.values()],
  getPeer: (f: string) => worlds[current].peers.get(f.toLowerCase()),
  addPeer: (p: { fingerprint: string }) => { worlds[current].peers.set(p.fingerprint.toLowerCase(), { ...p }); },
  peerNeedsPairing: (p: { role?: string; tlsCertificateFingerprint?: string }) => !p.role || !p.tlsCertificateFingerprint,
}));
vi.mock('./annex-network-channel', () => ({
  setUnknownPeerReasonProvider: vi.fn(),
  localMember: () => self(current),
  setMembersProvider: (p: World['provider']) => { worlds[current].provider = p; },
  setSelfPairingProvider: (p: World['selfPairing']) => { worlds[current].selfPairing = p; },
  onNetworkMessage: (l: World['listener']) => { worlds[current].listener = l; return () => {}; },
  broadcast: (message: unknown, to: (f: string) => boolean = () => true) => {
    const from = current;
    for (const who of NAMES) if (who !== from && to(FPS[who]) && !down.has(linkKey(from, who))) outbox.push({ to: who, from, message });
    return 1;
  },
}));

const IDENTITY_CREATED = '2026-01-01T00:00:00.000Z';

function record(n: Name, joinedAt: string, pairingId?: string) {
  return {
    fingerprint: FPS[n], publicKey: `key-${FPS[n]}`, certFingerprint: cert(CODE[n]), certPem: `PEM-${cert(CODE[n])}`,
    name: n, icon: 'computer', color: 'indigo', kind: 'desktop' as const, hosts: ['127.0.0.1'], port: 9443, joinedAt,
    ...(pairingId && { pairingId }),
  };
}

/** This machine's own record, as the channel builds it: its pairing once known, else its identity's age. */
function self(n: Name) {
  const pairing = worlds[n].selfPairing?.();
  return pairing ? record(n, pairing.joinedAt, pairing.id) : record(n, IDENTITY_CREATED);
}

function peer(n: Name, pairedAt: string, addedBy: Name, pairingId?: string) {
  const m = record(n, pairedAt, pairingId);
  return {
    fingerprint: m.fingerprint, publicKey: m.publicKey, alias: n, icon: 'computer', color: 'indigo', pairedAt, lastSeen: '', role: 'member',
    kind: 'desktop', addedBy: FPS[addedBy], tlsCertificateFingerprint: m.certFingerprint, tlsCertificatePem: m.certPem, knownHosts: m.hosts, mainPort: m.port,
    ...(pairingId && { pairingId }),
  };
}

function flush() {
  for (let i = 0; i < 500 && outbox.length; i++) {
    const { to, from, message } = outbox.shift()!;
    if (down.has(linkKey(from, to))) continue;
    as(to, () => worlds[to].listener?.(FPS[from], message));
  }
}

/** The channel opens between two machines that have each other as members: a hello and a view each way. */
function open(a: Name, b: Name) {
  for (const [from, to] of [[a, b], [b, a]] as Array<[Name, Name]>) {
    if (!as(to, () => worlds[to].peers.has(FPS[from]))) continue;
    outbox.push({ to, from, message: { v: 1, type: 'hello', member: as(from, () => self(from)) } });
    outbox.push({ to, from, message: { v: 1, type: 'members', ...as(from, () => worlds[from].provider!(worlds[from].peers.has(FPS[to]) ? FPS[to] : undefined)) } });
  }
  flush();
}

const has = (who: Name, other: Name) => as(who, () => worlds[who].peers.has(FPS[other]));

it.each([false, true])('a phone introduction waits for both computers, including after identity reset (%s)', (reset) => {
  const PHONE_FP = fp('0f');
  // C is the existing Mac, A the new (or reset) Mac. X represents A's old identity.
  network(reset ? ['C', 'X'] : ['C']);
  for (const n of ['A', 'C'] as Name[]) as(n, () => {
    worlds[n].peers.set(PHONE_FP, { ...peer('P', T0, n), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone' });
    worlds[n].mod!.ensureOwnPairing();
  });
  const mini = as('C', () => self('C'));
  const fresh = as('A', () => self('A'));
  as('A', () => worlds.A.mod!.vouchFromPhone(PHONE_FP, [mini]));
  flush();
  expect(worlds.A.peers.get(FPS.C)?.networkPending).toBe(true);
  expect(has('C', 'A')).toBe(false);
  // The phone isn't connected to C yet. Reconnecting the membership channel alone cannot finish.
  open('A', 'C');
  expect(worlds.A.peers.get(FPS.C)?.networkPending).toBe(true);
  if (reset) expect(has('C', 'X')).toBe(true);
  // The existing phone contract's third step finally reaches C with A's new record.
  as('C', () => worlds.C.mod!.vouchFromPhone(PHONE_FP, [fresh]));
  open('A', 'C');
  expect(worlds.A.peers.get(FPS.C)?.networkPending).toBeUndefined();
  expect(worlds.C.peers.get(FPS.A)?.networkPending).toBeUndefined();
  expect(worlds.C.peers.get(FPS.A)?.pairingId).toBe(fresh.pairingId);
  expect(worlds.A.peers.get(FPS.C)?.pairingId).toBe(mini.pairingId);
});


/** Each computer's own certificate record, in memory. */
async function memoryCertificates(): Promise<void> {
  const known = await import('./annex-known-certificates');
  known.resetKnownCertificatesForTests(known.memoryKnownCertificatesForTests());
}

function init(n: Name): void {
  const w = worlds[n];
  // As the app ends a device: its pairing goes, which records a removal unless the machine is leaving.
  as(n, () => w.mod!.initNetworkMembership({
    connect: () => {},
    endDevice: (f: string) => as(n, () => { w.ended.push(nameOf(f)); w.mod!.noteLocalRemoval(f); w.peers.delete(f.toLowerCase()); }),
  }));
}

/** Starts the membership module on `n` with what's stored there, as the app does. */
async function start(n: Name): Promise<void> {
  vi.resetModules();
  current = n;
  worlds[n].mod = await import('./annex-network-membership');
  await memoryCertificates();
  init(n);
}

/** As `start`, but only what the module holds in memory is lost: quick enough to do often. */
function restartInPlace(n: Name): void {
  const kept = JSON.parse(JSON.stringify(worlds[n].stored)) as Record<string, unknown>;
  as(n, () => worlds[n].mod!.resetMembershipForTests());
  worlds[n].stored = kept;
  init(n);
}

beforeEach(async () => {
  outbox.length = 0;
  down.clear();
  for (const n of NAMES) {
    const w = worlds[n];
    w.peers.clear(); w.stored = {}; w.ended = [];
    await start(n);
  }
});

const T0 = '2026-11-01T09:00:00.000Z';
const PAIRING: Record<Name, string> = { P: 'pairing-p-000001', A: 'pairing-a-000001', C: 'pairing-c-000001', X: 'pairing-x-000001', Q: 'pairing-q-000001' };

/** Every machine in `names` has every other as a member, with that member's one pairing. */
function network(names: Name[]) {
  for (const a of names) for (const b of names) if (a !== b) as(a, () => worlds[a].peers.set(FPS[b], peer(b, T0, a, PAIRING[b])));
  for (const n of names) worlds[n].stored = { removals: [], confirmations: {}, renamedAt: {}, removedNames: {}, selfPairing: { id: PAIRING[n], joinedAt: T0 } };
}

/**
 * Two desktops pair as the app does it (annex-client asks, annex-server answers): the client offers its
 * pairing, the server keeps it or makes one, starts its own if it has none, and answers with both. The
 * client keeps the server's, or makes one when a removal it holds ended that. Either refuses a new member
 * before anything is saved, and then this is false.
 */
function pairDesktops(client: Name, server: Name): boolean {
  if (as(client, () => worlds[client].mod!.refusesNewMember(FPS[server]))) return false;
  if (as(server, () => worlds[server].mod!.refusesNewMember(FPS[client]))) return false;
  const offered = as(client, () => worlds[client].mod!.ownPairing());
  const joiner = as(server, () => worlds[server].mod!.pairingForJoiner(FPS[client], offered));
  const answered = as(server, () => worlds[server].mod!.ensureOwnPairing());
  const own = as(client, () => worlds[client].mod!.pairingForJoiner(FPS[server], answered));
  as(server, () => { worlds[server].peers.set(FPS[client], peer(client, joiner.joinedAt, server, joiner.id)); worlds[server].mod!.noteLocalJoin(FPS[client]); });
  as(client, () => {
    worlds[client].peers.set(FPS[server], peer(server, own.joinedAt, client, own.id));
    worlds[client].mod!.adoptOwnPairing(joiner);
    worlds[client].mod!.noteLocalJoin(FPS[server]);
  });
  return true;
}

const selfOf = (n: Name) => as(n, () => worlds[n].mod!.ownPairing());
const removeOn = (who: Name, gone: Name) => as(who, () => { worlds[who].mod!.noteLocalRemoval(FPS[gone]); worlds[who].peers.delete(FPS[gone]); });
/** The person at `who` agrees to leave, after another member said it was removed. */
const agreeToLeave = (who: Name) => as(who, () => worlds[who].mod!.answerLeaveRequest(worlds[who].mod!.leaveRequest()!.id, true));
const offline = (n: Name) => { for (const o of NAMES) if (o !== n) down.add(linkKey(n, o)); };

it('converges on the new self epoch when a phone rejoins a desktop whose old pairing was removed', () => {
  network(['A', 'C']);
  offline('A');
  removeOn('C', 'A');
  expect(as('C', () => worlds.C.mod!.currentView().removals)).toContainEqual(expect.objectContaining({ fingerprint: FPS.A, pairingId: PAIRING.A }));
  // A retains a1 but no longer has C's peer record when the phone introduces C again.
  worlds.A.peers.delete(FPS.C);
  const PHONE_FP = fp('0f');
  for (const n of ['A', 'C'] as Name[]) as(n, () => {
    worlds[n].peers.set(PHONE_FP, { ...peer('P', T0, n), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone' });
  });
  const oldA = as('A', () => self('A'));
  const c = as('C', () => self('C'));
  as('A', () => worlds.A.mod!.vouchFromPhone(PHONE_FP, [c]));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-02T09:00:00.000Z'));
    as('C', () => worlds.C.mod!.vouchFromPhone(PHONE_FP, [oldA]));
  } finally {
    vi.useRealTimers();
  }
  const newEpoch = worlds.C.peers.get(FPS.A)?.pairingId;
  expect(newEpoch).not.toBe(PAIRING.A);
  expect(selfOf('A')?.id).toBe(PAIRING.A);
  down.clear();
  open('A', 'C');
  expect(selfOf('A')?.id).toBe(newEpoch);
  expect(worlds.C.peers.get(FPS.A)?.pairingId).toBe(newEpoch);
  expect(worlds.A.peers.get(FPS.C)?.networkPending).toBeUndefined();
  expect(worlds.C.peers.get(FPS.A)?.networkPending).toBeUndefined();
  expect(worlds.A.ended).toEqual([]);
});

describe('four desktops (#3107)', () => {
  it('a new desktop pairing with a member doesn\'t move that member\'s pairing, so a removal from a member that missed it still takes where that member was paired', () => {
    network(['P', 'A', 'C']);
    offline('C');
    pairDesktops('X', 'P');
    open('P', 'X'); open('P', 'A'); open('A', 'X');
    for (const n of ['A', 'X'] as Name[]) expect(as(n, () => worlds[n].peers.get(FPS.P))).toMatchObject({ pairedAt: T0, pairingId: PAIRING.P });
    // C wakes, and the person removes P there before C has heard anything.
    removeOn('C', 'P');
    down.clear();
    open('C', 'A'); open('C', 'X');
    for (const n of ['C', 'A'] as Name[]) expect(has(n, 'P')).toBe(false);
    // X never paired with A or C itself, so P stays there until it's removed there.
    expect(has('X', 'P')).toBe(true);
  });

  it('an existing member pairing as the client with a new desktop keeps its pairing (it says which it has)', () => {
    network(['P', 'A', 'C']);
    offline('C');
    pairDesktops('P', 'X');
    open('P', 'X'); open('P', 'A'); open('A', 'X');
    expect(selfOf('P')).toEqual({ id: PAIRING.P, joinedAt: T0 });
    for (const n of ['A', 'X'] as Name[]) expect(as(n, () => worlds[n].peers.get(FPS.P)?.pairingId)).toBe(PAIRING.P);
    removeOn('C', 'P');
    down.clear();
    open('C', 'A'); open('C', 'X');
    for (const n of ['C', 'A'] as Name[]) expect(has(n, 'P')).toBe(false);
    // X never paired with A or C itself, so P stays there until it's removed there.
    expect(has('X', 'P')).toBe(true);
  });

  it('a new desktop pairing as the client gets one pairing, the one the member made, and a removal of it takes everywhere', () => {
    network(['P', 'A', 'C']);
    pairDesktops('X', 'P');
    open('P', 'X');
    // A hears of X from P, then is cut off.
    open('P', 'A');
    expect(selfOf('X')?.id).toBe(as('P', () => worlds.P.peers.get(FPS.X)?.pairingId));
    expect(as('A', () => worlds.A.peers.get(FPS.X)?.pairingId)).toBe(selfOf('X')?.id);
    removeOn('A', 'X');
    open('A', 'P'); open('A', 'C');
    expect(has('P', 'X')).toBe(false);
    expect(has('C', 'X')).toBe(false);
  });

  it('a device paired again on a computer with a slow clock keeps its new pairing', () => {
    network(['P', 'A', 'C']);
    offline('P');
    removeOn('A', 'P');
    open('A', 'C');
    expect(has('C', 'P')).toBe(false);
    // P, which was off, pairs again with C moments later; C's clock is a minute behind A's.
    const removedAt = as('A', () => worlds.A.mod!.currentView().removals[0].removedAt);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.parse(removedAt) - 60_000));
      down.clear();
      pairDesktops('P', 'C');
    } finally {
      vi.useRealTimers();
    }
    open('P', 'C'); open('A', 'C'); open('A', 'P');
    for (const n of ['C', 'A'] as Name[]) expect(has(n, 'P')).toBe(true);
    expect(worlds.P.ended).toEqual([]);
  });

  it('a removed machine paired again as the server keeps its new pairing', async () => {
    network(['P', 'A', 'C']);
    removeOn('A', 'P');
    flush();
    // P heard it, and stays until the person there agrees; its pairing then ends.
    expect(worlds.P.ended).toEqual([]);
    expect(selfOf('P')?.id).toBe(PAIRING.P);
    expect(await agreeToLeave('P')).toBe(true);
    expect(selfOf('P')).toBeUndefined();
    expect(has('C', 'P')).toBe(false);
    pairDesktops('C', 'P');
    open('C', 'P');
    open('A', 'C');
    expect(has('C', 'P')).toBe(true);
    expect(has('A', 'P')).toBe(true);
  });

  it('a machine removed while off, paired again as the client, doesn\'t leave when the old removal reaches it first', () => {
    network(['P', 'A', 'C']);
    offline('P');
    removeOn('A', 'P');
    open('A', 'C');
    down.clear();
    down.add(linkKey('P', 'C'));
    pairDesktops('P', 'C');
    // A's view, with the old removal, reaches P before C's does.
    as('P', () => worlds.P.listener!(FPS.A, { v: 1, type: 'members', ...as('A', () => worlds.A.provider!()) }));
    expect(worlds.P.ended).toEqual([]);
    down.clear();
    open('P', 'C');
    expect(has('C', 'P')).toBe(true);
  });

  it('a phone joining a new desktop to the network leaves every member\'s pairing as it is', () => {
    network(['P', 'A', 'C']);
    // The phone is a member of P, and pairs with new desktop Y, then vouches P's view to it.
    const PHONE_FP = fp('0f');
    as('P', () => worlds.P.peers.set(PHONE_FP, { ...peer('P', T0, 'P', 'pairing-phone-001'), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone', alias: 'Phone' }));
    as('X', () => {
      worlds.X.peers.set(PHONE_FP, { ...peer('P', T0, 'X', 'pairing-phone-001'), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone', alias: 'Phone' });
      worlds.X.mod!.ensureOwnPairing();
    });
    const view = as('P', () => worlds.P.provider!()) as { members: Array<{ fingerprint: string }> };
    as('X', () => worlds.X.mod!.vouchFromPhone(PHONE_FP, view.members as never));
    // Complete the phone contract's third step before trusting network mutations.
    as('P', () => worlds.P.mod!.vouchFromPhone(PHONE_FP, [as('X', () => self('X'))]));
    flush();
    for (const n of ['P', 'A', 'C'] as Name[]) expect(as('X', () => worlds.X.peers.get(FPS[n])?.pairingId)).toBe(PAIRING[n]);
    offline('C');
    open('X', 'P'); open('X', 'A');
    for (const n of ['P', 'A', 'C'] as Name[]) expect(selfOf(n)?.id).toBe(PAIRING[n]);
    removeOn('C', 'P');
    down.clear();
    open('C', 'A'); open('C', 'X');
    for (const n of ['C', 'A'] as Name[]) expect(has(n, 'P')).toBe(false);
    // X never paired with A or C itself, so P stays there until it's removed there.
    expect(has('X', 'P')).toBe(true);
  });

  it('a member phone pairing with a new desktop offers its kept pairing, so a removal of it made elsewhere still takes where that computer was paired', () => {
    network(['P', 'A', 'C']);
    // The phone is a member on P, A and C with one pairing; it keeps that pairing from its first answer.
    const PHONE_FP = fp('0f');
    const phonePairing = { id: 'pairing-phone-001', joinedAt: T0 };
    const phonePeer = (owner: Name) => ({ ...peer('P', T0, owner, phonePairing.id), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone', alias: 'Phone' });
    for (const n of ['P', 'A', 'C'] as Name[]) as(n, () => worlds[n].peers.set(PHONE_FP, phonePeer(n)));
    // It pairs with new desktop X, sending its kept pairing: X keeps it.
    const joined = as('X', () => worlds.X.mod!.pairingForJoiner(PHONE_FP, phonePairing));
    expect(joined).toEqual(phonePairing);
    as('X', () => { worlds.X.peers.set(PHONE_FP, phonePeer('X')); worlds.X.mod!.ensureOwnPairing(); });
    const view = as('P', () => worlds.P.provider!()) as { members: unknown[] };
    as('X', () => worlds.X.mod!.vouchFromPhone(PHONE_FP, view.members as never));
    as('P', () => worlds.P.mod!.vouchFromPhone(PHONE_FP, [as('X', () => self('X'))]));
    flush();
    offline('C');
    open('X', 'P'); open('X', 'A');
    for (const n of ['P', 'A', 'X'] as Name[]) expect(as(n, () => worlds[n].peers.get(PHONE_FP)?.pairingId)).toBe(phonePairing.id);
    as('C', () => { worlds.C.mod!.noteLocalRemoval(PHONE_FP); worlds.C.peers.delete(PHONE_FP); });
    down.clear();
    open('C', 'A'); open('C', 'X'); open('C', 'P');
    for (const n of ['P', 'A', 'C'] as Name[]) expect(as(n, () => worlds[n].peers.has(PHONE_FP))).toBe(false);
    // X learned of C through the phone, so the phone stays there until it's removed there.
    expect(as('X', () => worlds.X.peers.has(PHONE_FP))).toBe(true);
  });

  describe('two computers that joined through a phone', () => {
    const PHONE_FP = fp('0f');
    const phone = (owner: Name) => ({ ...peer('X', T0, owner, 'pairing-phone-001'), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone', alias: 'Phone' });
    const removePhone = (who: Name) => { as(who, () => { worlds[who].mod!.noteLocalRemoval(PHONE_FP); worlds[who].peers.delete(PHONE_FP); }); flush(); };
    const pending = (who: Name) => as(who, () => worlds[who].mod!.pendingRemovals());
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['P', 'A']);
      for (const [n, o] of [['P', 'A'], ['A', 'P']] as Array<[Name, Name]>) worlds[n].peers.set(FPS[o], { ...peer(o, T0, n, PAIRING[o]), addedBy: PHONE_FP });
    });
    afterEach(() => { vi.useRealTimers(); });

    it('the phone removed on one is still on the other, and both are done once it is removed there too, later', () => {
      for (const n of ['P', 'A'] as Name[]) worlds[n].peers.set(PHONE_FP, phone(n));
      removePhone('P');
      expect(worlds.A.peers.has(PHONE_FP)).toBe(true);
      expect(pending('P')).toEqual([expect.objectContaining({ fingerprint: PHONE_FP, confirmedBy: [], waitingOn: [], stillOn: [FPS.A] })]);
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      removePhone('A');
      expect(pending('A')).toEqual([]);
      expect(pending('P')).toEqual([]);
    });

    it('a removal is done on a computer that never listed the device, connected or not', () => {
      worlds.A.peers.set(PHONE_FP, phone('A'));
      removePhone('A');
      expect(pending('A')).toEqual([]);
      expect(worlds.P.peers.has(PHONE_FP)).toBe(false);
      worlds.A.peers.set(PHONE_FP, { ...phone('A'), pairingId: 'pairing-phone-002', pairedAt: '2026-11-20T09:01:00.000Z' });
      down.add(linkKey('A', 'P'));
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      removePhone('A');
      expect(pending('A')).toEqual([expect.objectContaining({ waitingOn: [FPS.P] })]);
      down.clear();
      open('A', 'P');
      expect(pending('A')).toEqual([]);
    });
  });

  it('a computer that kept its place and was paired again is asked once when it is removed again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C']);
      const asks = () => as('A', () => worlds.A.mod!.leaveRequest());
      const keep = () => as('A', () => worlds.A.mod!.answerLeaveRequest(worlds.A.mod!.leaveRequest()!.id, false));
      removeOn('C', 'A');
      flush();
      expect(await keep()).toBe(true);
      // C pastes A's link: C has the removal, so it makes A's new pairing, and A learns it from C.
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      pairDesktops('C', 'A');
      flush();
      expect(selfOf('A')?.id).not.toBe(PAIRING.A);
      expect(as('C', () => worlds.C.peers.get(FPS.A)?.pairingId)).toBe(selfOf('A')?.id);
      expect(asks()).toBeNull();
      vi.setSystemTime('2026-11-20T09:10:00.000Z');
      removeOn('C', 'A');
      flush();
      expect(asks()).toMatchObject({ from: 'C' });
      expect(await keep()).toBe(true);
      open('A', 'C');
      expect(asks()).toMatchObject({ from: 'C', kept: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['kept its place', true, 'C', 'A'],
    ['kept its place', true, 'A', 'C'],
    ['has not answered yet', false, 'C', 'A'],
    ['has not answered yet', false, 'A', 'C'],
  ] as Array<[string, boolean, Name, Name]>)('a computer that %s (%s) and is paired again with the one that removed it, %s asking %s, is back everywhere', async (_what, keeps, client, server) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C', 'X']);
      const asks = () => as('A', () => worlds.A.mod!.leaveRequest());
      removeOn('C', 'A');
      flush();
      expect(has('X', 'A')).toBe(false);
      expect(asks()).toMatchObject({ from: 'C' });
      if (keeps) expect(await as('A', () => worlds.A.mod!.answerLeaveRequest(worlds.A.mod!.leaveRequest()!.id, false))).toBe(true);
      // One pastes the other's link while X is off.
      offline('X');
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      pairDesktops(client, server);
      flush();
      expect(as('X', () => worlds.X.mod!.currentView().removals)).toContainEqual(expect.objectContaining({ fingerprint: FPS.A, pairingId: PAIRING.A }));
      // X's view, with the old removal, reaches C before C's reaches X.
      down.clear();
      open('X', 'C');
      open('X', 'A');
      const now = selfOf('A')?.id;
      expect(now).not.toBe(PAIRING.A);
      for (const n of ['C', 'X'] as Name[]) expect(worlds[n].peers.get(FPS.A)?.pairingId).toBe(now);
      expect(worlds.X.peers.get(FPS.A)?.networkPending).toBeUndefined();
      expect(as('X', () => worlds.X.mod!.currentView().removals)).toEqual([]);
      expect(worlds.A.ended).toEqual([]);
      expect(asks()).toBeNull();
      // X can still remove it: C takes that, and A asks.
      vi.setSystemTime('2026-11-20T09:10:00.000Z');
      removeOn('X', 'A');
      flush();
      expect(has('C', 'A')).toBe(false);
      expect(asks()).toMatchObject({ from: 'X' });
      expect(worlds.A.ended).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Opens the channel only where each has the other, as the app does. */
  const connect = (a: Name, b: Name) => { if (has(a, b) && has(b, a)) open(a, b); };
  const connectAll = () => { for (const [a, b] of [['A', 'P'], ['A', 'X'], ['X', 'C'], ['A', 'C'], ['P', 'X'], ['P', 'C'], ['Q', 'A'], ['Q', 'P'], ['Q', 'C'], ['Q', 'X']] as Array<[Name, Name]>) connect(a, b); };
  const PHONE_FP = fp('0f');
  const addPhone = (n: Name) => worlds[n].peers.set(PHONE_FP, { ...peer('P', T0, n, 'pairing-phone-001'), fingerprint: PHONE_FP, publicKey: `key-${PHONE_FP}`, kind: 'phone', alias: 'Phone' });
  /** The phone, a member on `to`, vouches for `n` there. */
  const vouch = (to: Name, n: Name) => { const record = as(n, () => self(n)); return as(to, () => worlds[to].mod!.vouchFromPhone(PHONE_FP, [record])); };
  const asks = (n: Name) => as(n, () => worlds[n].mod!.leaveRequest());
  const answers = (n: Name, leave: boolean) => as(n, () => worlds[n].mod!.answerLeaveRequest(worlds[n].mod!.leaveRequest()!.id, leave));
  /** Everything saved on these computers. */
  const saved = (...names: Name[]) => JSON.stringify(names.map((n) => [[...worlds[n].peers], worlds[n].stored]));

  it.each([false, true].flatMap((throughPhone) => [false, true].flatMap((keeps) =>
    ([['A', 'C'], ['C', 'A']] as Array<[Name, Name]>).map(([client, server]) => ({ throughPhone, keeps, client, server }))),
  ))('a removed computer keeps its members and takes no new one, until one that removed it pairs with it again: %o', async ({ throughPhone, keeps, client, server }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C', 'X']);
      addPhone('A');
      // X didn't pair with C itself, so C's removals don't count there.
      if (throughPhone) Object.assign(worlds.X.peers.get(FPS.C)!, { addedBy: fp('0f') });
      offline('X');
      removeOn('C', 'A');
      flush();
      if (keeps) expect(await answers('A', false)).toBe(true);
      const stands = () => {
        expect(asks('A')).toEqual({ id: expect.any(String), from: 'C', ...(keeps && { kept: true }) });
        expect(selfOf('A')).toEqual({ id: PAIRING.A, joinedAt: T0 });
        expect(has('A', 'C') && has('A', 'X')).toBe(true);
        expect(has('A', 'P') || has('C', 'A')).toBe(false);
      };
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      for (const round of [1, 2]) {
        const before = saved('A', 'P');
        expect([round, pairDesktops('A', 'P'), pairDesktops('P', 'A')]).toEqual([round, false, false]);
        expect(vouch('A', 'P')).toEqual({ added: [], skipped: [], refused: true });
        expect(saved('A', 'P')).toBe(before);
        stands();
        await start('A');
      }
      // X, still listing A, pairs with P and tells A. A doesn't take it, which X shows as waiting.
      down.clear();
      down.add(linkKey('X', 'C'));
      down.add(linkKey('P', 'C'));
      pairDesktops('P', 'X');
      flush();
      connectAll();
      stands();
      expect(as('X', () => worlds.X.mod!.joinConfirmation(FPS.P))?.waitingOn).toContain(FPS.A);
      // Pairing again with X, which has no removal of it, changes nothing.
      expect(pairDesktops('A', 'X') && pairDesktops('X', 'A')).toBe(true);
      flush();
      stands();
      expect(outbox).toEqual([]);
      // C, which removed it, gives it a later pairing: it takes new members again.
      vi.setSystemTime('2026-11-20T09:10:00.000Z');
      expect(pairDesktops(client, server)).toBe(true);
      flush();
      expect(asks('A')).toBeNull();
      expect(selfOf('A')?.id).not.toBe(PAIRING.A);
      down.clear();
      connectAll(); connectAll(); connectAll();
      const all: Name[] = ['P', 'A', 'C', 'X'];
      for (const n of all) for (const other of all) if (n !== other) expect([n, other, has(n, other)]).toEqual([n, other, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a phone that joins a removed computer again where it was removed ends the removal through that one\'s view', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C']);
      addPhone('C');
      removeOn('C', 'A');
      flush();
      expect(asks('A')).not.toBeNull();
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      expect(vouch('C', 'A').added).toEqual([FPS.A]);
      flush();
      connect('A', 'C');
      expect(asks('A')).toBeNull();
      expect(selfOf('A')?.id).toBe(worlds.C.peers.get(FPS.A)?.pairingId);
      expect(pairDesktops('P', 'A')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('a removed computer that removed its last member can still leave, also after a restart, and then pair (kept: %s)', async (keeps) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C', 'X']);
      offline('X');
      removeOn('C', 'A');
      flush();
      if (keeps) expect(await answers('A', false)).toBe(true);
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      removeOn('A', 'C');
      removeOn('A', 'X');
      await start('A');
      expect(worlds.A.peers.size).toBe(0);
      expect(asks('A')).not.toBeNull();
      // One it removed counts as new, also the one that removed it.
      for (const n of ['P', 'C', 'X'] as Name[]) {
        const before = saved('A', n);
        expect(pairDesktops('A', n) || pairDesktops(n, 'A')).toBe(false);
        expect(saved('A', n)).toBe(before);
      }
      expect(await answers('A', true)).toBe(true);
      expect(asks('A')).toBeNull();
      vi.setSystemTime('2026-11-20T09:10:00.000Z');
      expect(pairDesktops('P', 'A')).toBe(true);
      flush();
      down.clear();
      connectAll(); connectAll();
      expect(has('A', 'P') && has('P', 'A')).toBe(true);
      expect(asks('A')).toBeNull();
      expect(has('C', 'A')).toBe(false);
      for (const n of ['C', 'X'] as Name[]) expect(has(n, 'P')).toBe(false);
      vi.setSystemTime('2026-11-20T09:15:00.000Z');
      expect(pairDesktops('A', 'C')).toBe(true);
      flush();
      connectAll();
      expect(has('A', 'C') && has('C', 'A')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removals made on a removed computer, before and after it heard, hold and are told once it is back', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C', 'X', 'Q']);
      // A removed Q before, and C and X haven't heard.
      down.add(linkKey('A', 'C'));
      offline('X');
      removeOn('A', 'Q');
      flush();
      down.delete(linkKey('A', 'C'));
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      removeOn('C', 'A');
      flush();
      expect(asks('A')).not.toBeNull();
      vi.setSystemTime('2026-11-20T09:10:00.000Z');
      removeOn('A', 'X');
      flush();
      expect(has('C', 'Q') && has('C', 'X')).toBe(true);
      vi.setSystemTime('2026-11-20T09:15:00.000Z');
      expect(pairDesktops('A', 'C')).toBe(true);
      flush();
      connect('A', 'C');
      for (const n of ['A', 'C'] as Name[]) for (const gone of ['Q', 'X'] as Name[]) expect([n, gone, has(n, gone)]).toEqual([n, gone, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('whatever is done at a removed computer and outside devices, none gets into the network until a member pairs with it, and leaving always lets it pair', async () => {
    const SEED = 20261223;
    const SEQUENCES = 300;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let sequence = 0; sequence < SEQUENCES; sequence++) {
        const seed = SEED + sequence;
        // mulberry32: the same steps for the same seed.
        let at = seed;
        const random = () => {
          at = (at + 0x6d2b79f5) | 0;
          let t = Math.imul(at ^ (at >>> 15), 1 | at);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
        let time = Date.parse('2026-11-20T09:00:00.000Z');
        const tick = () => { time += 1000 + Math.floor(random() * 300_000); vi.setSystemTime(time); };
        tick();
        outbox.length = 0;
        down.clear();
        for (const n of NAMES) {
          worlds[n].peers.clear();
          worlds[n].ended = [];
          worlds[n].stored = { removals: [], confirmations: {}, renamedAt: {}, removedNames: {} };
          restartInPlace(n);
        }
        const throughPhone = random() < 0.5;
        const begin = pick(['', 'P paired before A heard', 'Q paired with C', 'A had removed Q, which C still lists'] as const);
        const steps = [throughPhone ? 'X joined through a phone' : 'X was off', ...(begin ? [begin] : [])];
        const fail = (what: string): never => { throw new Error(`${what}. Seed ${seed}: ${steps.join(', ')}`); };
        const settle = () => { flush(); if (outbox.length > 0) fail('Messages never stop'); };

        const earlier = begin === 'A had removed Q, which C still lists';
        network(earlier ? ['A', 'C', 'X', 'Q'] : ['A', 'C', 'X']);
        addPhone('A');
        if (throughPhone) Object.assign(worlds.X.peers.get(FPS.C)!, { addedBy: fp('0f') });
        offline('X');
        if (earlier) { down.add(linkKey('A', 'C')); removeOn('A', 'Q'); settle(); down.delete(linkKey('A', 'C')); tick(); }
        removeOn('C', 'A');
        // The removal is on its way when P pairs, so P is one of the members A has when it hears.
        if (begin === 'P paired before A heard') pairDesktops('P', 'A');
        settle();
        if (begin === 'Q paired with C') { tick(); pairDesktops('Q', 'C'); settle(); }
        down.clear();
        if (!asks('A')) fail('A did not hear of its removal');

        // A member of C's network in its own right: A gets back by pairing with one that removed it, or anew.
        const member: Name | undefined = begin === 'P paired before A heard' ? 'P' : begin ? 'Q' : undefined;
        const removedOnA = new Set<Name>(earlier ? ['Q'] : []);
        let left = false;
        let memberRemovedA = false;
        let back = false;
        /** Whether `who` was removed and can't take `n`, which it doesn't list. */
        const refuses = (who: Name, n: Name) => !!asks(who) && !has(who, n);
        /** Does `run`, which should be refused or not; a refusal changes nothing on either side. */
        const joins = (other: Name, refused: boolean, run: () => boolean): boolean => {
          const before = saved('A', other);
          if (run() === refused) fail(refused ? `A and ${other} joined` : `A and ${other} could not join`);
          if (refused && saved('A', other) !== before) fail('A refusal changed something');
          return !refused;
        };
        const pair = (client: Name, server: Name) => {
          const other = client === 'A' ? server : client;
          if (!joins(other, refuses('A', other) || refuses(other, 'A'), () => pairDesktops(client, server))) return;
          if (other === member && (left || memberRemovedA)) back = true;
          removedOnA.delete(other);
        };
        const phoneBrings = (n: Name) => joins(n, refuses('A', n), () => {
          const result = vouch('A', n);
          if (result.added.length > 0) removedOnA.delete(n);
          return !result.refused;
        });
        const check = () => {
          for (const n of removedOnA) if (has('A', n)) fail(`A lists ${n}, removed there`);
          if (back) return;
          for (const n of ['C', 'X'] as Name[]) for (const o of ['P', 'Q'] as Name[]) if (o !== member && has(n, o)) fail(`${n} lists ${o}`);
          if (has('C', 'A')) fail('C lists A');
          if (left) return;
          if (!asks('A')) fail('A is not offered to leave');
          if (selfOf('A')?.id !== PAIRING.A) fail('A has another pairing of its own');
          for (const o of ['P', 'Q'] as Name[]) if (has('A', o) && !(o === 'P' && member === 'P')) fail(`A took ${o}`);
        };
        const rename = (n: Name, other: Name) => as(n, () => worlds[n].mod!.renameMember(FPS[other], `${other} ${steps.length}`));
        const outside: Name[] = ['P', 'Q'];
        const actions: Array<{ name: string; can?: () => boolean; run: () => unknown }> = [
          ...outside.flatMap((n) => [
            { name: `A asks ${n} to pair`, run: () => pair('A', n) },
            { name: `${n} asks A to pair`, run: () => pair(n, 'A') },
            { name: `the phone brings ${n} to A`, can: () => worlds.A.peers.has(PHONE_FP), run: () => phoneBrings(n) },
            { name: `${n} removes A`, can: () => has(n, 'A'), run: () => { memberRemovedA ||= n === member; removeOn(n, 'A'); } },
            { name: `A renames ${n}`, can: () => has('A', n), run: () => rename('A', n) },
            { name: `${n} renames A`, can: () => has(n, 'A'), run: () => rename(n, 'A') },
          ]),
          ...(['P', 'Q', 'C', 'X'] as Name[]).map((n) => ({ name: `A removes ${n}`, can: () => has('A', n), run: () => { removedOnA.add(n); removeOn('A', n); } })),
          {
            name: 'A removes every member',
            can: () => worlds.A.peers.size > 0,
            run: () => {
              for (const n of ['P', 'Q', 'C', 'X'] as Name[]) if (has('A', n)) { removedOnA.add(n); removeOn('A', n); }
              as('A', () => { worlds.A.mod!.noteLocalRemoval(PHONE_FP); worlds.A.peers.delete(PHONE_FP); });
            },
          },
          ...(['A', ...outside] as Name[]).flatMap((n) => [
            { name: `Keep on ${n}`, can: () => !!asks(n), run: () => answers(n, false) },
            { name: `Leave on ${n}`, can: () => !!asks(n), run: () => { left ||= n === 'A'; return answers(n, true); } },
            { name: `${n} restarts`, run: () => restartInPlace(n) },
          ]),
          ...([['A', 'P'], ['A', 'Q'], ['A', 'X'], ['X', 'C'], ['A', 'C'], ['Q', 'C'], ['P', 'C']] as Array<[Name, Name]>)
            .map(([a, b]) => ({ name: `${a} and ${b} reconnect`, can: () => has(a, b) && has(b, a), run: () => connect(a, b) })),
        ];
        for (let step = 3 + Math.floor(random() * 12); step > 0; step--) {
          tick();
          const action = pick(actions.filter((a) => a.can?.() ?? true));
          steps.push(action.name);
          await action.run();
          // Sometimes the next thing happens before these messages arrive.
          if (random() < 0.8) settle();
          check();
        }
        settle();
        connectAll(); connectAll();
        settle();
        check();
        // Leaving always lets A pair; so does pairing again with C, which removed it, while A still lists it.
        const leaves = async (n: Name) => {
          steps.push(`Leave on ${n} at the end`);
          left ||= n === 'A';
          await answers(n, true);
          if (asks(n)) fail(`${n} is still asked after leaving`);
          tick();
        };
        tick();
        if (asks('A') && (left || back || !has('A', 'C') || random() < 0.5)) await leaves('A');
        // A removal A made may have reached the other one too: it leaves as well.
        if (refuses('C', 'A')) await leaves('C');
        const [client, server] = pick([['A', 'C'], ['C', 'A']] as Array<[Name, Name]>);
        steps.push(`${client} asks ${server} to pair`);
        pair(client, server);
        settle();
        if (asks('A')) fail('The removal still stands after pairing with C');
        tick();
        if (refuses('P', 'A')) await leaves('P');
        steps.push('P asks A to pair at the end');
        pair('P', 'A');
        settle();
        for (const n of removedOnA) if (has('A', n)) fail(`A lists ${n}, removed there`);
        for (const n of ['C', 'P'] as Name[]) if (!has(n, 'A') || !has('A', n)) fail(`A and ${n} do not list each other after pairing`);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 30_000); // 300 random sequences

  it.each([true, false])('a computer told of its removal by another member can still be paired again by the one that made it (keeps its place: %s)', async (keeps) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C', 'X']);
      const asks = () => as('A', () => worlds.A.mod!.leaveRequest());
      down.add(linkKey('A', 'C'));
      removeOn('C', 'A');
      const removal = as('C', () => worlds.C.mod!.currentView().removals)[0];
      flush();
      // X passes it on; A never heard it from C.
      as('A', () => worlds.A.listener!(FPS.X, { v: 1, type: 'member-removed', removal }));
      expect(asks()).toMatchObject({ from: 'X' });
      if (keeps) expect(await as('A', () => worlds.A.mod!.answerLeaveRequest(worlds.A.mod!.leaveRequest()!.id, false))).toBe(true);
      // C pastes A's link.
      offline('X');
      down.delete(linkKey('A', 'C'));
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      pairDesktops('C', 'A');
      flush();
      const now = selfOf('A')?.id;
      expect(now).not.toBe(PAIRING.A);
      expect(asks()).toBeNull();
      down.clear();
      open('X', 'C');
      open('X', 'A');
      for (const n of ['C', 'X'] as Name[]) expect(worlds[n].peers.get(FPS.A)?.pairingId).toBe(now);
      expect(worlds.A.ended).toEqual([]);
      expect(asks()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([['C', 'A'], ['A', 'C']] as Array<[Name, Name]>)('a computer paired again on a clock behind its earlier join time is back everywhere, %s asking %s', async (client, server) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      network(['A', 'C', 'X']);
      // A joined at a time another computer's fast clock gave it.
      const joinedAt = '2026-11-20T12:00:00.000Z';
      for (const n of ['C', 'X'] as Name[]) Object.assign(worlds[n].peers.get(FPS.A)!, { pairedAt: joinedAt });
      worlds.A.stored.selfPairing = { id: PAIRING.A, joinedAt };
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      removeOn('C', 'A');
      flush();
      expect(await as('A', () => worlds.A.mod!.answerLeaveRequest(worlds.A.mod!.leaveRequest()!.id, false))).toBe(true);
      offline('X');
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      pairDesktops(client, server);
      flush();
      down.clear();
      open('X', 'C');
      open('X', 'A');
      const now = selfOf('A');
      expect(now?.id).not.toBe(PAIRING.A);
      expect(now?.joinedAt).toBe('2026-11-20T12:00:00.001Z');
      for (const n of ['C', 'X'] as Name[]) expect(worlds[n].peers.get(FPS.A)?.pairingId).toBe(now?.id);
      expect(worlds.A.ended).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a member that never heard the old removal keeps a computer paired again after Keep, under its new pairing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-20T09:00:00.000Z');
      network(['A', 'C', 'X']);
      const asks = () => as('A', () => worlds.A.mod!.leaveRequest());
      offline('X');
      removeOn('C', 'A');
      flush();
      expect(await as('A', () => worlds.A.mod!.answerLeaveRequest(worlds.A.mod!.leaveRequest()!.id, false))).toBe(true);
      vi.setSystemTime('2026-11-20T09:05:00.000Z');
      pairDesktops('C', 'A');
      flush();
      const now = selfOf('A')?.id;
      // X still lists A under the old pairing, and says so first.
      down.clear();
      open('X', 'A');
      open('X', 'C');
      expect(selfOf('A')?.id).toBe(now);
      for (const n of ['C', 'X'] as Name[]) expect(worlds[n].peers.get(FPS.A)?.pairingId).toBe(now);
      for (const n of ['A', 'C', 'X'] as Name[]) expect(worlds[n].ended).toEqual([]);
      expect(asks()).toBeNull();
      vi.setSystemTime('2026-11-20T09:10:00.000Z');
      removeOn('X', 'A');
      flush();
      expect(asks()).toMatchObject({ from: 'X' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a machine that learns of its removal inside a view stays until the person there agrees', async () => {
    network(['P', 'A', 'C']);
    offline('P');
    removeOn('A', 'P');
    // A's view, with the removal of P, reaches P.
    as('P', () => worlds.P.listener!(FPS.A, { v: 1, type: 'members', ...as('A', () => worlds.A.provider!()) }));
    expect(worlds.P.ended).toEqual([]);
    expect(has('P', 'A') && has('P', 'C')).toBe(true);
    expect(await agreeToLeave('P')).toBe(true);
    expect(worlds.P.ended.sort()).toEqual(['A', 'C']);
    expect(has('P', 'A')).toBe(false);
    expect(has('P', 'C')).toBe(false);
    expect(selfOf('P')).toBeUndefined();
  });

  it('a removed machine leaves quietly: a member that hadn\'t heard of the removal stays', async () => {
    network(['A', 'C', 'X']);
    down.add(linkKey('A', 'C'));
    removeOn('A', 'X');
    flush();
    expect(worlds.X.ended).toEqual([]);
    expect(await agreeToLeave('X')).toBe(true);
    flush();
    expect(worlds.X.ended.sort()).toEqual(['A', 'C']);
    expect(worlds.C.ended).toEqual([]);
    expect(has('C', 'A')).toBe(true);
  });
});

/**
 * Documents existing behaviour (#3608); this is not a fix. Two desktops can each send a phone a
 * view that is right on its own but disagrees with the other's while they can't reach each
 * other: B lists F's newer pairing with no shareable address yet (as after a server-side join,
 * before F's hello), while a lagging C still lists F's older removal. They agree once B and C
 * exchange views. The receiver must take F's newer pairing even when it has no hosts.
 */
it('a lagging desktop keeps serving an older removal while another lists the newer pairing with no hosts, until they connect', () => {
  // A plays B, X plays F.
  network(['A', 'C', 'X']);
  removeOn('C', 'X');
  flush();
  const removedPairing = PAIRING.X;
  expect(has('A', 'X')).toBe(false);
  offline('C');

  // F pairs into B again while C can't hear: B's removal ends F's old pairing, so B makes a new one.
  pairDesktops('X', 'A');
  const newer = as('A', () => worlds.A.peers.get(FPS.X)!.pairingId as string);
  expect(newer).not.toBe(removedPairing);
  // As after a server-side join, before F's hello: B knows no address for F.
  as('A', () => worlds.A.peers.set(FPS.X, { ...worlds.A.peers.get(FPS.X)!, knownHosts: [], mainPort: undefined }));

  const viewB = as('A', () => worlds.A.mod!.currentView());
  const fOnB = viewB.members.find((m) => m.fingerprint === FPS.X)!;
  expect(fOnB).toMatchObject({ pairingId: newer, hosts: [] });
  expect(fOnB.port).toBeUndefined();
  expect(viewB.removals.some((r) => r.fingerprint === FPS.X)).toBe(false);

  const viewC = as('C', () => worlds.C.mod!.currentView());
  expect(viewC.members.some((m) => m.fingerprint === FPS.X)).toBe(false);
  expect(viewC.removals).toContainEqual(expect.objectContaining({ fingerprint: FPS.X, pairingId: removedPairing }));

  // B and C connect: C takes the newer pairing and drops the old removal.
  down.clear();
  open('A', 'C');
  expect(as('C', () => worlds.C.peers.get(FPS.X)?.pairingId)).toBe(newer);
  expect(as('C', () => worlds.C.mod!.currentView().removals.some((r) => r.fingerprint === FPS.X))).toBe(false);
});
