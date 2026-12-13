import { createSecretKey } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { InstallationDenial, InstallationId, InstallationRef } from '../../../shared/mcp-installation';
import { slotDigest, type VaultHead, type VaultVersion, type VaultWriter } from './rollback';
import { InstallationVault, RefreshNotRotatedError, type VaultBackend, type VaultHost } from './vault';

const first = 'first' as InstallationId;
const second = 'second' as InstallationId;
const connect = { kind: 'connect', family: 'one' as InstallationRef<'family'> } as const;
const rotate = { kind: 'rotate', family: 'two' as InstallationRef<'family'> } as const;
const unavailable = 'vault unavailable';

function material(n: number) {
  return { credential: Buffer.from(`example-credential-${n}`), refresh: Buffer.from(`example-refresh-${n}`) };
}

function denial(version: VaultVersion, kind: InstallationDenial['kind'] = 'disconnect'): InstallationDenial {
  return { ...version, kind, transactionId: 'request' as InstallationRef<'transaction'> };
}

// The independent ledger and OS key survive restoration of the local slots.
// Share a synthetic key across fixtures to exercise authenticated context binding.
const key = createSecretKey(Buffer.alloc(32, 1));
function fixture(id = first) {
  const initial: VaultHead = {
    hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'agent', partId: 'part',
    installationId: id, partRevision: 1, revision: 1, generation: 1, sequence: 1,
    vaultVersion: 0, family: null, digest: null, attempt: null, denial: null, journal: 'clean',
    refreshTag: null, refreshRejected: false,
  };
  const disk = {
    spent: new Set<string>(),
    head: initial, slots: null as string | null, witness: true, owner: 0, clean: true, starts: [] as boolean[],
    state: 'strong' as ReturnType<VaultBackend['state']>,
  };
  let epoch = 0;
  const events: string[] = [];
  const hooks = { step: (_name: string) => {} };
  function step(name: string) {
    events.push(name);
    hooks.step(name);
    return true;
  }
  const host: VaultHost = {
    acquire(target): VaultWriter {
      if (target !== id || disk.owner) throw new Error('busy');
      const token = disk.owner = ++epoch;
      const cleanStart = disk.clean;
      disk.starts.push(cleanStart);
      disk.clean = false;
      const current = () => disk.owner === token;
      return {
        cleanStart, current, spent: disk.spent,
        readWitness: () => disk.witness ? disk.head : null,
        advance(before, after, additions) {
          if (!current() || !disk.witness || !isDeepStrictEqual(disk.head, before)) return false;
          if (new Set(additions).size !== additions.length || additions.some(tag => disk.spent.has(tag))) return false;
          for (const tag of additions) disk.spent.add(tag);
          disk.head = after;
          return step(after.attempt ? 'reserved' : after.journal);
        },
        readSlots() { step('read'); return disk.slots; },
        replaceSlots(slots) {
          if (!current()) return false;
          disk.slots = slots;
          return step(slots === null ? 'cleared' : 'written');
        },
        release(clean) {
          if (current()) {
            disk.owner = 0;
            disk.clean = clean;
          }
        },
      };
    },
    backend: {
      state() { step('state'); return disk.state; },
      withKey(_id, use) { step('key'); use(key); },
    },
    reset: () => step('reset'), verify: () => step('verify'), replay: () => step('replay'),
    reconcileRemoval: () => step('inspect'),
    restoreFences: () => step('fences'), reconcile: () => step('reconcile'),
    invalidate: () => step('invalidate'), acknowledge: () => step('acknowledge'), remove: () => step('remove'),
    invalidateLeases: () => step('invalidate-leases'),
    authorize: () => step('authorize'), use: () => step('use'), refresh: () => step('refresh'),
  };
  const create = () => new InstallationVault(id, host);
  const vault = create();
  function provision() { return vault.replace(vault.open(), connect, material(1)); }
  return { disk, host, create, vault, provision, events, hooks };
}

describe('installation vault', () => {
  it('erases caller buffers on success and refusal', () => {
    const { vault } = fixture();
    const firstInput = material(1);
    const next = vault.replace(vault.open(), connect, firstInput);
    const refused = material(2);
    expect(() => vault.replace({ ...next, generation: 0 }, rotate, refused)).toThrow(unavailable);
    for (const input of [firstInput, refused]) {
      expect(input.credential).toEqual(Buffer.alloc(input.credential.length));
      expect(input.refresh).toEqual(Buffer.alloc(input.refresh.length));
    }
  });

  it('reopens cleanly after a refused lease', () => {
    const { vault, host, provision, disk, create } = fixture();
    const version = provision();
    host.authorize = () => false;
    expect(() => vault.use(version)).toThrow(unavailable);
    expect(vault.quarantined).toBe(false);
    vault.close();
    expect(disk.clean).toBe(true);
    host.authorize = () => true;
    const reopened = create();
    expect(reopened.open()).toEqual(version);
    expect(disk.starts).toEqual([true, true]);
    reopened.use(version);
  });

  it.each(['boot', 'use', 'replace'] as const)('releases cleanly after lock during %s and reopens after unlock', phase => {
    const { vault, provision, disk, create, events } = fixture();
    const version = provision();
    if (phase === 'boot') vault.close();
    disk.state = 'locked';
    if (phase === 'boot') expect(() => vault.open()).toThrow(unavailable);
    if (phase === 'use') expect(() => vault.use(version)).toThrow(unavailable);
    if (phase === 'replace') expect(() => vault.replace(version, rotate, material(2))).toThrow(unavailable);
    expect(vault.quarantined).toBe(false);
    expect(events).toContain('invalidate-leases');
    vault.close();
    expect(disk.clean).toBe(true);
    disk.state = 'strong';
    const reopened = create();
    expect(reopened.open()).toEqual(version);
    expect(disk.starts.at(-1)).toBe(true);
    reopened.use(version);
  });

  it('retries a locked open on the same instance with a clean writer', () => {
    const { vault, disk, provision } = fixture();
    const version = provision();
    vault.close();
    disk.state = 'locked';
    for (let i = 0; i < 2; i++) {
      expect(() => vault.open()).toThrow(unavailable);
      expect(disk.owner).not.toBe(0);
      expect(vault.quarantined).toBe(false);
    }
    disk.state = 'strong';
    expect(() => vault.use(version)).toThrow(unavailable);
    expect(() => vault.beginRefresh(version)).toThrow(unavailable);
    expect(() => vault.replace(version, rotate, material(2))).toThrow(unavailable);
    expect(vault.open()).toEqual(version);
    expect(disk.starts).toEqual([true, true, true, true]);
    vault.use(version);
  });

  it('records a locked disconnect and refuses credential operations until a strong open', () => {
    const { vault, disk, events, provision } = fixture();
    const version = provision();
    vault.close();
    disk.state = 'locked';
    expect(() => vault.open()).toThrow(unavailable);
    events.length = 0;
    const denied = vault.deny(denial(version));
    expect(disk.head.journal).toBe('complete');
    expect(disk.slots).toBeNull();
    expect(events).not.toContain('key');
    disk.state = 'strong';
    events.length = 0;
    expect(() => vault.use(version)).toThrow(unavailable);
    expect(() => vault.beginRefresh(version)).toThrow(unavailable);
    expect(() => vault.replace(version, rotate, material(2))).toThrow(unavailable);
    const reconnect = { ...connect, family: rotate.family };
    expect(() => vault.replace(denied, reconnect, material(2))).toThrow(unavailable);
    expect(events).toEqual([]);
    expect(vault.quarantined).toBe(false);
    expect(vault.open()).toEqual(denied);
    expect(disk.starts.at(-1)).toBe(true);
    vault.use(vault.replace(denied, reconnect, material(2)));
  });

  it.each(['disconnect', 'retire'] as const)('replays a locked %s after a crash before close', kind => {
    const { vault, disk, events, provision, create } = fixture();
    const version = provision();
    vault.close();
    disk.state = 'locked';
    expect(() => vault.open()).toThrow(unavailable);
    events.length = 0;
    vault.deny(denial(version, kind));
    expect(disk.head.journal).toBe('complete');
    expect(disk.slots).toBeNull();
    expect(events).not.toContain('key');
    disk.owner = 0;
    events.length = 0;
    const boot = create();
    expect(() => boot.open()).toThrow(unavailable);
    expect(disk.starts.at(-1)).toBe(false);
    expect(events).toEqual(['reset', 'verify', 'replay', 'fences', 'reconcile']);
    expect(boot.quarantined).toBe(true);
  });

  it.each(['retire', 'disconnect'] as const)('requires host intent before %s effects', kind => {
    const { vault, host, provision, events, disk } = fixture();
    const version = provision();
    events.length = 0;
    host.authorizeDenial = intent => intent.kind !== kind;
    expect(() => vault.deny(denial(version, kind))).toThrow(unavailable);
    expect(disk.head.journal).toBe('clean');
    expect(events).toEqual([]);
    vault.use(version);
  });

  it('stores only sealed slots and hands a short-lived buffer to the fixed broker', () => {
    const { vault, disk, host, provision } = fixture();
    const version = provision();
    expect(disk.slots).toBeTruthy();
    expect(JSON.stringify([disk, version, vault])).not.toContain('example-');
    let retained: Uint8Array | undefined;
    host.use = (target, bytes) => {
      expect(target).toEqual(version);
      expect(bytes).toEqual(material(1).credential);
      retained = bytes;
      return true;
    };
    expect(vault.use(version)).toBeUndefined();
    expect(retained).toEqual(Buffer.alloc(material(1).credential.length));
  });

  it.each(['locked', 'basic_text', 'weak', 'unknown', 'unavailable'] as const)(
    'refuses %s at boot, write and use, while allowing durable local denial', state => {
      const boot = fixture();
      boot.disk.state = state;
      expect(() => boot.vault.open()).toThrow(unavailable);
      boot.vault.close();
      expect(boot.disk.owner).toBe(0);
      expect(boot.disk.clean).toBe(true);
      const write = fixture();
      const base = write.vault.open();
      write.disk.state = state;
      expect(() => write.vault.replace(base, connect, material(1))).toThrow(unavailable);
      expect(write.disk.slots).toBeNull();
      const { disk, vault, provision, events } = fixture();
      const version = provision();
      events.length = 0;
      disk.state = state;
      expect(() => vault.use(version)).toThrow(unavailable);
      vault.deny(denial(version));
      expect(events).not.toContain('key');
      expect(disk.head.journal).toBe('complete');
      expect(disk.slots).toBeNull();
    },
  );

  it('scrubs provider errors and rejects deferred key access', () => {
    const { vault, host, provision, events } = fixture();
    const version = provision();
    let deferred: Parameters<VaultBackend['withKey']>[1];
    host.backend.withKey = (_id, callback) => {
      deferred = callback;
      throw new Error('example-credential-1');
    };
    expect(() => vault.use(version)).toThrow(/^vault unavailable$/);
    expect(() => deferred(key)).toThrow(unavailable);
    expect(events).not.toContain('use');
  });

  it('refuses a concurrent writer and synchronous broker reentry', () => {
    const { vault, create, host, provision } = fixture();
    const version = provision();
    expect(() => create().open()).toThrow(unavailable);
    host.use = () => {
      expect(() => vault.beginRefresh(version)).toThrow(unavailable);
      return true;
    };
    vault.use(version);
    vault.close();
    expect(create().open()).toEqual(version);
  });

  it('allows denial after failed recovery without reopening admission', () => {
    const { host, disk, vault } = fixture();
    host.verify = () => false;
    expect(() => vault.open()).toThrow(unavailable);
    const denied = vault.deny(denial(disk.head));
    expect(disk.head.journal).toBe('complete');
    expect(() => vault.replace(denied, connect, material(1))).toThrow(unavailable);
    expect(vault.quarantined).toBe(true);
  });

  it('rejects another installation’s reference without touching the key', () => {
    const { vault, provision, events } = fixture();
    const version = provision();
    events.length = 0;
    expect(() => vault.use({ ...version, installationId: second })).toThrow(unavailable);
    expect(events).toEqual([]);
    vault.use(version);
  });

  it.each(['writer', 'backend', 'witness'] as const)('fences %s loss during key access', loss => {
    const { vault, provision, hooks, disk, events } = fixture();
    const version = provision();
    hooks.step = name => {
      if (name !== 'key') return;
      if (loss === 'writer') disk.owner = 0;
      if (loss === 'backend') disk.state = 'locked';
      if (loss === 'witness') disk.witness = false;
    };
    expect(() => vault.use(version)).toThrow(unavailable);
    expect(vault.quarantined).toBe(loss !== 'backend');
    expect(events).not.toContain('use');
  });

  it.each(['purpose', 'installation', 'generation'] as const)(
    'authenticates the %s independently of the outer snapshot digest', swap => {
      const { vault, provision, disk, create, events } = fixture();
      const original = provision();
      const previous = JSON.parse(disk.slots!);
      if (swap === 'purpose') previous.credential = previous.refresh;
      if (swap === 'installation') {
        const other = fixture(second);
        other.provision();
        previous.credential = JSON.parse(other.disk.slots!).credential;
      }
      if (swap === 'generation') vault.replace(original, rotate, material(2));
      vault.close();
      const control = create();
      control.use(control.open());
      expect(events).toContain('use');
      control.close();
      events.length = 0;
      disk.slots = JSON.stringify(previous);
      disk.head = { ...disk.head, digest: slotDigest(disk.slots) };
      const reopened = create();
      const version = reopened.open();
      expect(() => reopened.use(version)).toThrow(unavailable);
      expect(events).not.toContain('use');
    },
  );

  it('quarantines a restored valid ciphertext before accessing the OS key', () => {
    const { vault, disk, provision, create, events } = fixture();
    const original = provision();
    const old = disk.slots;
    const next = vault.replace(original, rotate, material(2));
    expect(next.generation).toBe(original.generation + 1);
    vault.close();
    disk.slots = old;
    events.length = 0;
    const restored = create();
    expect(() => restored.open()).toThrow(unavailable);
    expect(restored.quarantined).toBe(true);
    expect(events).not.toContain('key');
  });

  it.each(['credential', 'refresh'] as const)('rejects an older family’s %s across rotations and restart', purpose => {
    for (const reuse of [false, true]) {
      const { vault, provision, create, disk } = fixture();
      vault.replace(provision(), rotate, material(2));
      vault.close();
      const fresh = create();
      const version = fresh.open();
      expect(disk.spent.size).toBe(4);
      const input = material(3);
      if (reuse) input.credential = material(1)[purpose];
      const replace = () => fresh.replace(version, { ...rotate, family: 'three' as InstallationRef<'family'> }, input);
      if (reuse) {
        expect(replace).toThrow(unavailable);
        expect(disk.spent.size).toBe(4);
      } else {
        fresh.use(replace());
        expect(disk.spent.size).toBe(6);
      }
    }
  });

  it('refuses an unchanged refresh token without quarantine or replay', () => {
    const { vault, provision, create, events, disk } = fixture();
    const version = provision();
    const attempt = vault.beginRefresh(version);
    const reply = { ...material(2), refresh: material(1).refresh };
    expect(() => vault.replace(version, { kind: 'refresh', attempt }, reply)).toThrow(RefreshNotRotatedError);
    expect(vault.quarantined).toBe(false);
    expect(disk.head.attempt).toBeNull();
    expect(() => vault.beginRefresh(version)).toThrow(expect.objectContaining({ code: 'refresh_not_rotated' }));
    vault.close();
    expect(disk.clean).toBe(true);
    const reopened = create();
    expect(reopened.open()).toEqual(version);
    expect(() => reopened.use(version)).toThrow(RefreshNotRotatedError);
    expect(() => reopened.beginRefresh(version)).toThrow(RefreshNotRotatedError);
    expect(events.filter(event => event === 'refresh')).toHaveLength(1);
    reopened.use(reopened.replace(version, rotate, material(3)));
  });

  it('refuses to publish after backend lock loss at the slot barrier', () => {
    const { vault, provision, disk, hooks, create } = fixture();
    const current = provision();
    const before = disk.head;
    hooks.step = name => {
      if (name === 'written') disk.state = 'locked';
    };
    expect(() => vault.replace(current, rotate, material(2))).toThrow(unavailable);
    expect(disk.head).toBe(before);
    expect(vault.quarantined).toBe(true);
    vault.close();
    disk.clean = true;
    disk.state = 'strong';
    expect(() => create().open()).toThrow(unavailable);
  });

  it('blocks a spent refresh on boot even with an otherwise clean snapshot', () => {
    const { vault, provision, disk, create, events } = fixture();
    vault.beginRefresh(provision());
    vault.close();
    disk.clean = true;
    events.length = 0;
    expect(() => create().open()).toThrow(unavailable);
    expect(events).toEqual(['reset', 'verify', 'fences', 'reconcile']);
  });

  it('reserves before refresh dispatch and commits a single same-family successor', () => {
    const { vault, provision, host, events, disk } = fixture();
    const current = provision();
    let sends = 0;
    host.refresh = (version, attempt, bytes) => {
      sends++;
      expect(disk.head.attempt).toBe(attempt);
      expect(version).toEqual(current);
      expect(bytes).toEqual(material(1).refresh);
      return true;
    };
    const attempt = vault.beginRefresh(current);
    expect(vault.beginRefresh(current)).toBe(attempt);
    expect(sends).toBe(1);
    expect(() => vault.use(current)).toThrow(unavailable);
    const next = vault.replace(current, { kind: 'refresh', attempt }, material(2));
    expect(next).toEqual({ ...current, vaultVersion: current.vaultVersion + 1 });
    expect(disk.head.attempt).toBeNull();
    vault.use(next);
    expect(events).toContain('use');
    expect(() => vault.replace(current, { kind: 'refresh', attempt }, material(3))).toThrow(unavailable);
  });

  it('keeps the other installation usable while a disconnected refresh returns late', () => {
    const a = fixture();
    const b = fixture(second);
    const av = a.provision();
    const bv = b.provision();
    const attempt = a.vault.beginRefresh(av);
    const disconnected = a.vault.deny(denial(av));
    const next = a.vault.replace(disconnected, { kind: 'connect', family: rotate.family }, material(2));
    expect(next.generation).toBe(av.generation + 2);
    expect(() => a.vault.replace(av, { kind: 'refresh', attempt }, material(3))).toThrow(unavailable);
    expect(a.disk.head.family).toBe(next.family);
    a.vault.use(next);
    b.vault.use(bv);
    expect(b.events).toContain('use');
  });

  it('redelivers once for a verified nonce challenge in the same reservation and erases both buffers', () => {
    const { vault, provision, host, disk } = fixture();
    const version = provision();
    const deliveries: Uint8Array[] = [];
    host.refresh = (target, attempt, bytes) => {
      expect(target).toEqual(version);
      expect(attempt).toBe(disk.head.attempt);
      expect(bytes).toEqual(material(1).refresh);
      deliveries.push(bytes);
      return true;
    };
    const attempt = vault.beginRefresh(version);
    const reserved = disk.head;
    let challenges = 0;
    host.consumeRefreshNonceChallenge = (target, current) => {
      challenges++;
      return isDeepStrictEqual(target, version) && current === attempt;
    };
    vault.retryRefreshNonce(version, attempt);
    expect(deliveries).toHaveLength(2);
    for (const bytes of deliveries) expect(bytes).toEqual(Buffer.alloc(bytes.length));
    expect(disk.head).toBe(reserved);
    expect(() => vault.retryRefreshNonce(version, attempt)).toThrow(unavailable);
    expect(vault.beginRefresh(version)).toBe(attempt);
    expect(challenges).toBe(1);
    expect(deliveries).toHaveLength(2);
    vault.use(vault.replace(version, { kind: 'refresh', attempt }, material(2)));
  });

  it('refuses unverified nonce retries and mismatched installation, generation or attempt before key access', () => {
    const { vault, provision, host, events } = fixture();
    const version = provision();
    const attempt = vault.beginRefresh(version);
    events.length = 0;
    expect(() => vault.retryRefreshNonce(version, attempt)).toThrow(unavailable);
    host.consumeRefreshNonceChallenge = () => false;
    expect(() => vault.retryRefreshNonce(version, attempt)).toThrow(unavailable);
    host.consumeRefreshNonceChallenge = () => true;
    expect(() => vault.retryRefreshNonce({ ...version, installationId: second }, attempt)).toThrow(unavailable);
    expect(() => vault.retryRefreshNonce({ ...version, generation: version.generation + 1 }, attempt)).toThrow(unavailable);
    expect(() => vault.retryRefreshNonce(version, 'other' as typeof attempt)).toThrow(unavailable);
    expect(events).not.toContain('key');
    expect(events).not.toContain('refresh');
  });

  it.each(['commit', 'abort', 'disconnect', 'retire', 'replacement', 'close'] as const)(
    'delivers nothing on a nonce retry after %s', outcome => {
      const { vault, provision, host, events } = fixture();
      const version = provision();
      const controller = new AbortController();
      const attempt = vault.beginRefresh(version, controller.signal);
      host.consumeRefreshNonceChallenge = () => true;
      let latest = version;
      if (outcome === 'commit') latest = vault.replace(version, { kind: 'refresh', attempt }, material(2));
      else if (outcome === 'abort') controller.abort();
      else if (outcome === 'close') vault.close();
      else {
        latest = vault.deny(denial(version, outcome === 'retire' ? 'retire' : 'disconnect'));
        if (outcome === 'replacement') {
          latest = vault.replace(latest, { ...connect, family: rotate.family }, material(2));
          vault.beginRefresh(latest);
        }
      }
      events.length = 0;
      expect(() => vault.retryRefreshNonce(version, attempt)).toThrow(unavailable);
      expect(() => vault.retryRefreshNonce(latest, attempt)).toThrow(unavailable);
      expect(events).not.toContain('key');
      expect(events).not.toContain('refresh');
    },
  );

  it('commits an authorized refresh reply after a post-delivery abort and reopens cleanly', () => {
    const { vault, provision, host, events, disk, create } = fixture();
    const controller = new AbortController();
    const version = provision();
    const attempt = vault.beginRefresh(version, controller.signal);
    controller.abort();
    host.consumeRefreshNonceChallenge = () => true;
    expect(() => vault.retryRefreshNonce(version, attempt)).toThrow(unavailable);
    expect(events.filter(event => event === 'refresh')).toHaveLength(1);
    const next = vault.replace(version, { kind: 'refresh', attempt }, material(2));
    expect(next).toEqual({ ...version, vaultVersion: version.vaultVersion + 1 });
    expect(disk.head.attempt).toBeNull();
    vault.close();
    expect(disk.clean).toBe(true);
    const reopened = create();
    expect(reopened.open()).toEqual(next);
    expect(disk.starts.at(-1)).toBe(true);
    host.use = (_version, bytes) => material(2).credential.equals(bytes);
    reopened.use(next);
  });

  it('requires live publication authority even after the refresh signal is aborted', () => {
    const { vault, provision, host, disk } = fixture();
    const controller = new AbortController();
    const version = provision();
    const attempt = vault.beginRefresh(version, controller.signal);
    controller.abort();
    host.authorize = (_version, operation) => operation !== 'refresh';
    expect(() => vault.replace(version, { kind: 'refresh', attempt }, material(2))).toThrow(unavailable);
    expect(disk.head.attempt).toBe(attempt);
    expect(disk.head.vaultVersion).toBe(version.vaultVersion);
  });

  it('rechecks cancellation at the final nonce retry dispatch', () => {
    const { vault, provision, host, events, hooks } = fixture();
    const controller = new AbortController();
    const version = provision();
    const attempt = vault.beginRefresh(version, controller.signal);
    events.length = 0;
    host.consumeRefreshNonceChallenge = () => true;
    hooks.step = name => { if (name === 'key') controller.abort(); };
    expect(() => vault.retryRefreshNonce(version, attempt)).toThrow(unavailable);
    expect(events).toContain('key');
    expect(events).not.toContain('refresh');
  });

  it('replays a retirement even after the old slots are restored', () => {
    const { vault, disk, provision, create, events } = fixture();
    const version = provision();
    const old = disk.slots;
    vault.deny(denial(version, 'retire'));
    vault.close();
    disk.slots = old;
    events.length = 0;
    expect(() => create().open()).toThrow(unavailable);
    expect(events).toEqual(['reset', 'verify', 'replay', 'fences', 'reconcile', 'read']);
  });

  for (const operation of ['disconnect', 'retire', 'rotate', 'refresh'] as const) {
    it.each([false, true])(`recovers at every ${operation} boundary with cleanStart=%s`, clean => {
      let recovered = 0;
      function run(cut?: number) {
        const f = fixture();
        const version = f.provision();
        f.events.length = 0;
        f.hooks.step = () => {
          if (cut === f.events.length) throw new Error('interrupted');
        };
        function act() {
          if (operation === 'rotate') f.vault.replace(version, rotate, material(2));
          else if (operation === 'refresh') {
            const attempt = f.vault.beginRefresh(version);
            f.vault.replace(version, { kind: 'refresh', attempt }, material(2));
          } else f.vault.deny(denial(version, operation));
        }
        if (cut === undefined) {
          act();
          return f.events.length;
        }
        expect(act).toThrow(unavailable);
        f.disk.owner = 0;
        f.disk.clean = clean;
        f.hooks.step = () => {};
        f.events.length = 0;
        const boot = f.create();
        let opened: VaultVersion | undefined;
        let refused = false;
        try {
          opened = boot.open();
        } catch (error) {
          refused = true;
          expect(error).toEqual(new Error(unavailable));
          expect(boot.quarantined).toBe(true);
        }
        expect(f.events).not.toContain('key');
        expect(f.events).not.toContain('remove');
        if (f.disk.head.denial) {
          expect(f.events).toContain('replay');
          expect(f.disk.head.journal).not.toBe('intent');
        }
        if (refused) return;
        expect(opened).toBeDefined();
        expect(clean).toBe(true);
        recovered++;
        const denied = operation === 'disconnect' || operation === 'retire';
        const post = {
          ...version,
          generation: operation === 'refresh' ? version.generation : version.generation + 1,
          revision: operation === 'refresh' ? version.revision : version.revision + 1,
          vaultVersion: denied ? version.vaultVersion : version.vaultVersion + 1,
          family: denied ? null : operation === 'rotate' ? rotate.family : version.family,
        };
        const before = isDeepStrictEqual(opened, version);
        expect(opened).toEqual(before ? version : post);
        if (f.disk.head.denial) expect(before).toBe(false);
        if (denied && !before) {
          expect(() => boot.use(post)).toThrow(unavailable);
          expect(f.events).not.toContain('use');
        } else {
          let matches = false;
          f.host.use = (target, bytes) => {
            matches = isDeepStrictEqual(target, opened) && material(before ? 1 : 2).credential.equals(bytes);
            return true;
          };
          boot.use(before ? version : post);
          expect(matches).toBe(true);
        }
      }
      const steps = run();
      for (let cut = 1; cut <= steps; cut++) run(cut);
      if (clean) expect(recovered).toBeGreaterThan(0);
    });
  }
});
