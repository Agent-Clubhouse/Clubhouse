/**
 * Network group projects (#3363), split for #4526: a catch-up answer that
 * outlives the pairing it was asked under.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, as, linkFor, network, registerNetworkSimHooks, sharedProject,
} from './__tests__/group-project-network-sim';
import { syncBuiltinESMExports } from 'module';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

registerNetworkSimHooks();

describe('a catch-up answer that outlives the pairing it was asked under', () => {
  // B holds copies of A's group projects. B's pairing with A is P1, then A is removed and paired again as P2.
  let pairingWithA: import('../../shared/types').AnnexPeer;
  const row = () => B.incarnation!.freshSavedPairing({ fingerprint: A.fp, publicKey: 'k', alias: 'Desk', pairedAt: '', role: 'member', kind: 'desktop',
    tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'cert' } as import('../../shared/types').AnnexPeer);
  const pairAgain = () => { const next = row(); B.pairing!.retireEndedPairings([pairingWithA], [next]); pairingWithA = next; };
  beforeEach(() => {
    pairingWithA = row();
    B.pairing!.configurePairingBindings({ peer: (f) => (f === A.fp ? pairingWithA : undefined), approved: () => true, self: () => B.fp, file: () => undefined });
  });
  let answered = false;
  beforeEach(() => {
    answered = false;
    const link = linkFor(B);
    B.host!.groupProjectHost.setNetworkLink({ ...link, sync: async (machine: string, request: unknown) => { const response = await link.sync(machine, request); answered = true; return response; } });
  });
  const copyOnB = (id: string) => as(B, async () => B.registry!.groupProjectRegistry.get(id));
  const copyActive = async (id: string) => as(B, async () => B.copies!.groupCopyActive((await B.registry!.groupProjectRegistry.get(id))!));
  /** Hold B's catch-up inside its first commit step, after the answer arrived, until released. */
  function pauseInside(target: object, method: string) {
    let release!: () => void; let reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { reached = r; });
    const original = (target as Record<string, (...args: unknown[]) => unknown>)[method];
    let paused = false;
    const spy = vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (!paused && answered) { paused = true; reached(); await gate; }
      return original.apply(this, args);
    });
    return { entered, release, restore: () => spy.mockRestore() };
  }

  it.each(['add', 'purge'] as const)('an answer admitted under P1 and released after P2 changes nothing (%s)', async (kind) => {
    const kept = await sharedProject(), other = await sharedProject();
    expect(await copyActive(kept)).toBe(true);
    // The host's next answer: a renamed project and a new one (add), or a deleted one (purge).
    await as(A, async (h) => {
      if (kind === 'add') { await h.groupProjectHost.update(kept, { name: 'Renamed under P1' }); await h.groupProjectHost.create('Added under P1', network); }
      else await h.groupProjectHost.delete(other);
    });
    const pause = kind === 'add'
      ? pauseInside(B.registry!.groupProjectRegistry, 'hasRecord')
      : pauseInside((B.host!.groupProjectHost as unknown as { replicaTombstones: object }).replicaTombstones, 'load');
    answered = false;
    const before = { kept: await copyOnB(kept), other: await copyOnB(other), list: (await as(B, async () => B.registry!.groupProjectRegistry.list())).map((p) => p.id).sort() };
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      await pause.entered;
      pairAgain();
      pause.release();
      await sync;
    } finally { pause.restore(); }
    expect(await copyOnB(kept)).toEqual(before.kept);
    expect(await copyOnB(other)).toEqual(before.other);
    expect((await as(B, async () => B.registry!.groupProjectRegistry.list())).map((p) => p.id).sort()).toEqual(before.list);
    // Not bound to P2 by the old answer: the copies stay switched off.
    expect(await copyActive(kept)).toBe(false);
    expect(await copyActive(other)).toBe(false);
  });

  /** Hold B's catch-up once, inside a file operation of its answer, until released. Fails if it is never reached. */
  function pauseFile(kind: 'mkdir' | 'readFile' | 'access' | 'tempSync', matches: (file: string) => boolean) {
    let release!: () => void; let reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { reached = r; });
    let paused = false;
    const take = (file: string) => !paused && answered && file.startsWith(B.home) && matches(file) && (paused = true);
    const hold = async () => { reached(); await gate; };
    const spies: Array<{ mockRestore(): void }> = [];
    if (kind === 'tempSync') {
      const open = fs.promises.open;
      spies.push(vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (take(String(args[0]))) {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); await hold(); });
        }
        return handle;
      }));
    } else {
      const original = fs.promises[kind] as (...args: unknown[]) => Promise<unknown>;
      spies.push(vi.spyOn(fs.promises, kind).mockImplementation((async (...args: unknown[]) => {
        if (take(String(args[0]))) await hold();
        return original(...args);
      }) as never));
    }
    syncBuiltinESMExports();
    const reachedInTime = Promise.race([entered.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
    return { reachedInTime, release, restore: () => { for (const spy of spies) spy.mockRestore(); syncBuiltinESMExports(); } };
  }
  const bytes = (file: string) => fsp.readFile(file, 'utf8').catch(() => null);
  const leftovers = async (file: string) => (await fsp.readdir(path.dirname(file)).catch(() => [] as string[]))
    .filter((name) => name.startsWith(`.${path.basename(file)}.tmp-`));
  async function releasedAfterRePair(pause: ReturnType<typeof pauseFile>) {
    answered = false;
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await pause.reachedInTime).toBe(true);
      pairAgain();
      pause.release();
      await sync;
    } finally { pause.restore(); }
  }

  it.each(['mkdir', 'tempSync'] as const)('a membership write paused in its %s and released after P2 leaves the file byte-identical', async (step) => {
    const id = await sharedProject();
    const file = await as(B, async () => B.paths!.membershipPath(id));
    const saved = await bytes(file);
    expect(saved).not.toBeNull();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (d) => { d.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'under P1' }); }));
    await releasedAfterRePair(pauseFile(step, (f) => step === 'mkdir' ? f === path.dirname(file) : f.startsWith(path.join(path.dirname(file), `.${path.basename(file)}.tmp-`))));
    expect(await bytes(file)).toBe(saved);
    expect(await leftovers(file)).toEqual([]);
    expect(await copyActive(id)).toBe(false);
  });

  it.each(['mkdir', 'tempSync'] as const)('a tombstone write paused in its %s and released after P2 records nothing and keeps the copy and its board', async (step) => {
    const kept = await sharedProject(), other = await sharedProject();
    const file = await as(B, async () => B.paths!.replicaTombstonesPath());
    const board = await as(B, async () => B.paths!.bulletinPath(other));
    await as(B, (h) => h.groupProjectHost.flushBoards());
    const saved = await bytes(file), boardSaved = await bytes(board);
    await as(A, (h) => h.groupProjectHost.delete(other));
    await releasedAfterRePair(pauseFile(step, (f) => step === 'mkdir' ? f === path.dirname(file) : f.startsWith(path.join(path.dirname(file), `.${path.basename(file)}.tmp-`))));
    expect(await bytes(file)).toBe(saved);
    expect(await leftovers(file)).toEqual([]);
    expect(await copyOnB(other)).not.toBeNull();
    expect(await bytes(board)).toBe(boardSaved);
    expect(await copyOnB(kept)).not.toBeNull();
  });

  it.each(['mkdir', 'tempSync'] as const)('a copy shared again, whose answer is paused in the tombstone removal\'s %s and released after P2, keeps the saved tombstone', async (step) => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'local' }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await copyOnB(id)).toBeNull();
    const file = await as(B, async () => B.paths!.replicaTombstonesPath());
    const saved = await bytes(file);
    expect(saved).toContain(id);
    await as(A, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'network' }));
    await releasedAfterRePair(pauseFile(step, (f) => step === 'mkdir' ? f === path.dirname(file) : f.startsWith(path.join(path.dirname(file), `.${path.basename(file)}.tmp-`))));
    expect(await bytes(file)).toBe(saved);
    expect(await leftovers(file)).toEqual([]);
    expect(await copyOnB(id)).toBeNull();
  });

  it('a purge paused inside the board folder removal and released after P2 keeps the folder and its files', async () => {
    const other = await sharedProject();
    await as(B, (h) => h.groupProjectHost.flushBoards());
    const [board, membership] = await as(B, async () => [B.paths!.bulletinPath(other), B.paths!.membershipPath(other)]);
    const dir = path.dirname(board);
    const saved = { board: await bytes(board), membership: await bytes(membership) };
    expect(saved.board).not.toBeNull();
    await as(A, (h) => h.groupProjectHost.delete(other));
    await releasedAfterRePair(pauseFile('access', (f) => f === dir));
    expect(fs.existsSync(dir)).toBe(true);
    expect(await bytes(board)).toBe(saved.board);
    expect(await bytes(membership)).toBe(saved.membership);
  });

  it('a purge paused inside the registry delete and released after P2 keeps the copy and its board', async () => {
    const other = await sharedProject();
    const board = await as(B, async () => B.paths!.bulletinPath(other));
    await as(B, (h) => h.groupProjectHost.flushBoards());
    const boardSaved = await bytes(board);
    await as(A, (h) => h.groupProjectHost.delete(other));
    const registry = B.registry!.groupProjectRegistry as unknown as { delete: (...a: unknown[]) => Promise<boolean>; ensureLoaded: () => Promise<void> };
    let deleting = false, release!: () => void, reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { reached = r; });
    const del = registry.delete.bind(registry), load = registry.ensureLoaded.bind(registry);
    const spies = [
      vi.spyOn(registry, 'delete').mockImplementation(async (...a: unknown[]) => { deleting = true; return del(...a); }),
      vi.spyOn(registry, 'ensureLoaded').mockImplementation(async () => { if (deleting) { deleting = false; reached(); await gate; } return load(); }),
    ];
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      await entered;
      pairAgain();
      release();
      await sync;
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(await copyOnB(other)).not.toBeNull();
    expect(await bytes(board)).toBe(boardSaved);
  });

  it('while a P2 answer is applied, the copy admits no one until the membership it arrived with is saved', async () => {
    const id = await sharedProject();
    const builder = `builder@${B.fp}`;
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (d) => { d.explicit.push({ address: builder, kind: 'durable', name: 'builder', addedAt: 'under P1' }); }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, async () => B.membership!.isMember(id, 'builder'))).toBe(true);
    // Removed and paired again; the host then leaves builder out, and B catches up under P2.
    pairAgain();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (d) => { d.explicit = d.explicit.filter((e) => e.address !== builder); }));
    const file = await as(B, async () => B.paths!.membershipPath(id));
    const pause = pauseFile('readFile', (f) => f === file);
    answered = false;
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await pause.reachedInTime).toBe(true);
      // The old membership still lists builder; the copy must not count it while the new one isn't saved.
      expect(await as(B, async () => B.registry!.groupProjectRegistry.get(id)).then((p) => p && B.copies!.groupCopyActive(p))).toBe(false);
      pause.release();
      await sync;
    } finally { pause.restore(); }
    expect(await copyActive(id)).toBe(true);
    expect(await as(B, async () => B.membership!.isMember(id, 'builder'))).toBe(false);
  });

  it('an ordinary catch-up under the same pairing still applies changes and drops deleted copies', async () => {
    const kept = await sharedProject(), other = await sharedProject();
    await as(A, async (h) => { await h.groupProjectHost.update(kept, { name: 'Renamed' }); await h.groupProjectHost.delete(other); });
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect((await copyOnB(kept))?.name).toBe('Renamed');
    expect(await copyActive(kept)).toBe(true);
    expect(await copyOnB(other)).toBeNull();
  });
});
