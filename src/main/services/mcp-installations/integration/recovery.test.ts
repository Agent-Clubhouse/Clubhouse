import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultOSKey } from '../vault-os-key';
import { VaultSlotStore } from '../vault-slot-store';
import { VaultWitness } from '../vault-witness';
import { describe, expect, it } from 'vitest';
import { fixture, type ProofInstallation } from './synthetic-provider';
import { pause } from './synthetic-service';

function denyAndReopen(instance: ProofInstallation) {
  const { installationId, hostInstance, projectRegistration, agentIncarnation, partId, partRevision, generation, revision }
    = instance.state;
  const transactionId = instance.deny();
  const priorBoot = instance.events;
  instance.restart();
  expect(instance.events).not.toBe(priorBoot);
  expect(instance.events).toEqual(['replay', 'fences', 'reconcile']);
  expect(instance.reconciledDenial).toEqual({ installationId, hostInstance, projectRegistration, agentIncarnation,
    partId, partRevision, generation, revision, transactionId, kind: 'disconnect' });
  expect(instance.state.generation).toBe(generation + 1);
  expect(instance.state.family).toBeNull();
}

function reopenRefreshed(instance: ProofInstallation) {
  const refreshed = instance.state;
  instance.restart();
  expect(instance.state).toEqual(refreshed);
  expect(instance.quarantined).toBe(false);
  expect(instance.status).toBe('needs_sign_in');
}

describe('vault and service recovery', () => {
  it('requires fresh authorization after losing the signer even with intact slots', async () => {
    const { a, start, service } = await fixture();
    const before = a.state;
    a.restart();
    expect(a.status).toBe('needs_sign_in');
    expect((await a.verify()).identity).toBe('stale');
    expect(() => start(a)).toThrow();
    expect(await a.connect()).toBe('connected');
    expect(a.state.generation).toBeGreaterThan(before.generation);
    expect(a.state.family).not.toBe(before.family);
    expect(service.clients.size).toBe(2);
    expect((await a.verify()).identity).toBe('match');
  });

  it('replays denial before reconciliation and leaves lost-key revocation unconfirmed', async () => {
    const { a, service } = await fixture();
    denyAndReopen(a);
    expect(a.status).toBe('needs_sign_in');
    expect((await a.revoke()).revocation).toBe('unconfirmed');
    expect(service.attempts).toHaveLength(0);
  });

  it('quarantines restored ciphertext under a newer witness without touching the other installation', async () => {
    const { a, b, start, stores } = await fixture();
    const snapshot = stores.get(a).snapshot();
    expect(snapshot !== null).toBe(true);
    expect(await a.refresh()).toBe('updated');
    reopenRefreshed(a);
    expect(() => a.restart(snapshot)).toThrow();
    expect(a.status).toBe('blocked');
    expect(() => start(a)).toThrow();
    expect((await b.verify()).identity).toBe('match');
  });

  it('redelivers only within the live reservation on a verified nonce challenge', async () => {
    const { a, service } = await fixture();
    const prior = a.state;
    service.challengeRefresh = true;
    const reuse: (boolean | number)[] = [];
    expect(await a.refresh(true, retry => {
      reuse.push(service.refreshRequests, retry.consume(), service.refreshRequests);
    })).toBe('updated');
    expect(reuse).toEqual([2, false, 2]);
    expect(service.refreshRequests).toBe(2);
    expect(a.retryChecks).toBe(1);
    expect(a.state).toEqual({ ...prior, vaultVersion: prior.vaultVersion + 1 });
    expect((await a.verify()).identity).toBe('match');
  });

  it('leaves a reservation spent when nonce redelivery is disabled', async () => {
    const { a, service } = await fixture();
    service.challengeRefresh = true;
    expect(await a.refresh(false)).toBe('failed');
    expect(service.refreshRequests).toBe(1);
    expect(a.retryChecks).toBe(1);
    expect(a.ready).toBe(false);
    expect(() => a.restart()).toThrow();
    expect(a.status).toBe('blocked');
  });

  it.each(['restart', 'disconnect', 'retire'] as const)('discards a non-authorizing staged pair on %s', async change => {
    const { a, start, service, stores } = await fixture();
    const store = stores.get(a);
    const before = a.state;
    const query = start(a);
    await query.opened;
    const hold = service.attestHold = pause();
    const pending = a.refresh();
    await hold.entered;
    expect(store.hasPending()).toBe(true);
    expect(a.state).toEqual(before);
    expect(a.ready).toBe(false);
    expect(await query.invoke(1)).toBe(false);
    expect(service.dispatches).toHaveLength(0);
    if (change === 'restart') {
      expect(() => a.restart()).toThrow();
      expect(a.status).toBe('blocked');
    } else a.deny(change);
    expect(store.hasPending()).toBe(false);
    hold.resume();
    expect(await pending).toBe('failed');
    expect(() => start(a)).toThrow();
    await query.done;
  });

  it.each([1, 2])('bounds attestation retries after %i explicit service outages', async failures => {
    const { a, service, stores } = await fixture();
    const posts = service.attestPosts;
    const probes = service.probes.length;
    service.attestFailures = failures;
    expect(await a.refresh()).toBe(failures === 1 ? 'updated' : 'failed');
    expect(service.probes.length - probes).toBe(2);
    expect(service.attestPosts - posts).toBe(4);
    expect(new Set(service.probes.slice(probes)).size).toBe(2);
    expect(service.refreshRequests).toBe(1);
    expect(stores.get(a).hasPending()).toBe(false);
    expect(a.ready).toBe(failures === 1);
  });

  it('sends no second probe if a 503 arrives at the original deadline', async () => {
    const { a, service } = await fixture();
    const posts = service.attestPosts;
    service.attestFailures = 1;
    const hold = service.attestHold = pause();
    const pending = a.refresh();
    await hold.entered;
    service.time += 15;
    hold.resume();
    expect(await pending).toBe('failed');
    expect(service.attestPosts - posts).toBe(2);
    expect(service.refreshRequests).toBe(1);
    expect(a.ready).toBe(false);
  });

  it('withholds fresh credentials until a signed binding matches the intended installation', async () => {
    const { a, b, service, start } = await fixture();
    const before = a.state;
    const posts = service.attestPosts;
    service.swapAgent = b.target.agentRef;
    expect(await a.refresh()).toBe('failed');
    expect(service.attestPosts - posts).toBe(2);
    expect(service.refreshRequests).toBe(1);
    expect(a.state).toEqual(before);
    expect(() => start(a)).toThrow();
  });

  it('does not publish a delayed refresh over a durable disconnect', async () => {
    const { a, b, service } = await fixture();
    const hold = service.responseHold = pause();
    const pending = a.refresh();
    await hold.entered;
    a.deny();
    const denied = a.state;
    expect((await b.verify()).identity).toBe('match');
    hold.resume();
    expect(await pending).toBe('failed');
    expect(a.state).toEqual(denied);
    expect(a.ready).toBe(false);
    expect((await a.revoke()).revocation).toBe('confirmed');
  });
});

// The OS key adapter rejects non-macOS hosts even with simulated wrapping.
it.skipIf(process.platform !== 'darwin')('reopens the file-backed installation and detects a slot-only restore', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'installation-')));
  const profile = join(root, 'profile');
  const ledger = join(root, 'ledger');
  let pair: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    for (const dir of [profile, ledger]) mkdirSync(dir, { mode: 0o700 });
    const witness = new VaultWitness(profile, ledger);
    const handles = new Map<string, string>();
    const backend = new VaultOSKey(profile, {
      isEncryptionAvailable: () => true,
      encryptString: value => {
        const handle = String(handles.size);
        handles.set(handle, value);
        return Buffer.from(handle);
      },
      decryptString: bytes => handles.get(bytes.toString()),
    }, () => 'keychain');
    pair = await fixture(false, head => {
      const id = head.installationId;
      backend.provision(id);
      witness.provision(head);
      const slots = new VaultSlotStore(profile, id);
      const pending = new VaultSlotStore(profile, (id + '-pending') as typeof id);
      return { backend, acquire: target => witness.acquire(target),
        savePending: value => { pending.replace(value, () => true); }, hasPending: () => pending.read() !== null,
        snapshot: () => slots.read(), restore: value => { slots.replace(value, () => true); } };
    });
    const { a, b, stores, start } = pair;
    const query = start(a);
    await query.opened;
    expect(await query.invoke(1)).toBe(true);
    query.close();
    await query.done;
    const snapshot = stores.get(a).snapshot();
    expect(snapshot !== null).toBe(true);
    expect(await a.refresh()).toBe('updated');
    reopenRefreshed(a);
    expect(() => a.restart(snapshot)).toThrow();
    expect(a.status).toBe('blocked');
    denyAndReopen(b);
    expect((await b.revoke()).revocation).toBe('unconfirmed');
    expect(await b.connect()).toBe('connected');
    const hold = pair.service.attestHold = pause();
    const pending = b.refresh();
    await hold.entered;
    expect(stores.get(b).hasPending()).toBe(true);
    expect(() => b.restartWithPendingFile()).toThrow();
    expect(stores.get(b).hasPending()).toBe(true);
    expect(b.status).toBe('blocked');
    hold.resume();
    expect(await pending).toBe('failed');
    expect(() => start(b)).toThrow();
  } finally {
    pair?.a.close();
    pair?.b.close();
    rmSync(root, { recursive: true, force: true });
  }
});
